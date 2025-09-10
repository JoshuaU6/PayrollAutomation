import { NextRequest, NextResponse } from 'next/server'
import { authManager } from '@server/auth-manager'
import { settingsManager } from '@server/settings-manager'

type ConsolidatedData = {
  pay_period_end_date: string
  employees: Array<{
    employee_name: string
    daily_entries: Array<{
      entry_date: string
      region_name: string
      hours: number
      hour_type: 'REGULAR' | 'OVERTIME' | 'HOLIDAY'
      overtime_rate: number | null
    }>
  }>
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json()
    const { consolidated_data } = body || {}
    if (!consolidated_data) {
      return NextResponse.json({ message: 'No timesheet data provided' }, { status: 400 })
    }

    const client = await authManager.getAuthenticatedClient()
    if (!client) {
      return NextResponse.json({ message: 'Not authenticated with Xero. Please connect first.', needs_reauth: true }, { status: 401 })
    }

    const tenantId = authManager.getTenantId()
    const data = consolidated_data as ConsolidatedData

    // Fetch live employees, PayItems and Region tracking options from Xero for validation and mapping
    const normalize = (s: string) => s.trim().toLowerCase()
    const simplify = (s: string) => normalize(s).replace(/[^a-z0-9]/g, '')
    let employeeNameToId = new Map<string, string>()
    let employeeIdToName = new Map<string, string>()
    let employeeIdToPayrollCalendarId = new Map<string, string>()
    let regionNameToTrackingOptionId = new Map<string, string>()
    let simplifiedRegionNameToTrackingOptionId = new Map<string, string>()
    let earningsRateNameToId = new Map<string, string>()
    let availableEarningsRateNames: string[] = []
    let defaultRegularEarningsRateId: string | undefined
    let defaultOvertimeEarningsRateId: string | undefined
    let availableRegionNames: string[] = []
    const regionMapping = settingsManager.getSetting<Record<string, string>>('xero.regionMapping') || {}
    const normalizedRegionMapping = new Map<string, string>()
    for (const [k, v] of Object.entries(regionMapping)) {
      if (k && v) normalizedRegionMapping.set(normalize(k), String(v).trim())
    }

    try {
      const empResp = await client.payrollUKApi.getEmployees(tenantId)
      if (Array.isArray(empResp.body?.employees)) {
        for (const e of empResp.body.employees as any[]) {
          const fullName = [e.firstName, e.middleNames, e.lastName].filter(Boolean).join(' ').trim()
          if (fullName) {
            employeeNameToId.set(normalize(fullName), e.employeeID)
            employeeIdToName.set(e.employeeID, fullName)
          }
          const calId = e?.payrollCalendarID || e?.payrollCalendarId || e?.PayrollCalendarID
          if (calId) employeeIdToPayrollCalendarId.set(e.employeeID, calId)
        }
      }
    } catch {}

    try {
      // Strategy 1: Try getPayItems if available in this SDK version
      const payItemsResp = await (client as any).payrollUKApi?.getPayItems?.(tenantId)
      const bodyAny: any = payItemsResp?.body ?? {}
      let earnings: any[] | undefined =
        bodyAny?.payItems?.earningsRates ||
        bodyAny?.PayItems?.EarningsRates ||
        bodyAny?.EarningsRates ||
        bodyAny?.earningsRates

      // Strategy 2: Some SDKs expose earningsRates at top-level
      if (!Array.isArray(earnings)) {
        earnings = bodyAny?.earningsRates
      }

      // Strategy 3: Direct endpoint if available
      if (!Array.isArray(earnings) || earnings.length === 0) {
        try {
          const ers = await (client as any).payrollUKApi.getEarningsRates?.(tenantId)
          const maybe = ers?.body?.earningsRates || ers?.body?.payItems?.earningsRates
          if (Array.isArray(maybe)) earnings = maybe
        } catch {}
      }

      // Strategy 4: UK Settings endpoint → settings.earningsRates
      if (!Array.isArray(earnings) || earnings.length === 0) {
        try {
          const settingsResp = await client.payrollUKApi.getSettings(tenantId)
          const sBody: any = settingsResp.body as any
          const maybe =
            sBody?.settings?.earningsRates ||
            sBody?.settings?.payItems?.earningsRates ||
            sBody?.payItems?.earningsRates ||
            sBody?.PayItems?.EarningsRates ||
            sBody?.earningsRates ||
            sBody?.EarningsRates
          if (Array.isArray(maybe)) earnings = maybe
        } catch {}
      }

      if (Array.isArray(earnings)) {
        for (const er of earnings) {
          const erName = er?.name || er?.earningsRateName
          const erId = er?.earningsRateID || er?.id
          if (erName && erId) {
            const normName = normalize(erName)
            earningsRateNameToId.set(normName, erId)
            availableEarningsRateNames.push(erName)
          }
        }

        // Pick sensible defaults if explicit names not found
        const pickByIncludes = (substr: string) => {
          const found = availableEarningsRateNames.find(n => normalize(n).includes(substr))
          return found ? earningsRateNameToId.get(normalize(found)) : undefined
        }
        // Common regular names
        defaultRegularEarningsRateId =
          earningsRateNameToId.get(normalize('Regular Hours')) ||
          pickByIncludes('regular') ||
          earningsRateNameToId.get(normalize('Ordinary Hours')) ||
          pickByIncludes('ordinary') ||
          earningsRateNameToId.get(normalize('Basic Hours')) ||
          pickByIncludes('basic') ||
          // Fallback: first available
          (availableEarningsRateNames.length > 0 ? earningsRateNameToId.get(normalize(availableEarningsRateNames[0])) : undefined)

        // Common overtime names
        defaultOvertimeEarningsRateId =
          earningsRateNameToId.get(normalize('Overtime Hours')) ||
          pickByIncludes('overtime') ||
          // Fallback to regular
          defaultRegularEarningsRateId
      }
    } catch {}

    // Settings-based override: allow specifying by name or ID
    const erMapping = settingsManager.getSetting<{ regular?: string, overtime?: string }>('xero.earningsRateMapping') || {}
    const coerceToId = (val?: string) => {
      if (!val) return undefined
      const trimmed = String(val).trim()
      // If GUID-ish, accept as ID directly
      if (/^[0-9a-fA-F-]{30,}$/.test(trimmed)) return trimmed
      // Else resolve by name
      const norm = normalize(trimmed)
      return earningsRateNameToId.get(norm)
    }
    const mappedRegular = coerceToId(erMapping.regular)
    const mappedOvertime = coerceToId(erMapping.overtime)
    if (mappedRegular) defaultRegularEarningsRateId = mappedRegular
    if (mappedOvertime) defaultOvertimeEarningsRateId = mappedOvertime

    try {
      const trackResp = await client.accountingApi.getTrackingCategories(tenantId)
      const regionCat = trackResp.body?.trackingCategories?.find((c: any) => c.name?.toLowerCase() === 'region')
      if (regionCat?.options) {
        availableRegionNames = (regionCat.options as any[]).map(o => o.name).filter(Boolean)
        for (const opt of regionCat.options as any[]) {
          if (opt.name) {
            const norm = normalize(opt.name)
            const simp = simplify(opt.name)
            regionNameToTrackingOptionId.set(norm, opt.trackingOptionID)
            simplifiedRegionNameToTrackingOptionId.set(simp, opt.trackingOptionID)
          }
        }
      }
    } catch {}

    const failures: Array<{ employee: string; reason: string }> = []
    const successes: Array<{ employee: string; entries: number }> = []
    const preparedPayloads: Array<any> = []
    let defaultPayrollCalendarId: string | undefined

    // Try to find a default payroll calendar ID from settings (fallback if employee-level not present)
    try {
      const s = await client.payrollUKApi.getSettings(tenantId)
      const sb: any = s.body as any
      const calendars: any[] = sb?.settings?.payrollCalendars || sb?.payrollCalendars || []
      if (Array.isArray(calendars) && calendars.length > 0) {
        const c0 = calendars[0]
        defaultPayrollCalendarId = c0?.payrollCalendarID || c0?.id || c0?.PayrollCalendarID
      }
    } catch {}

    const inputRegionsRaw = new Set<string>()
    const inputRegionsMapped = new Set<string>()

    for (const emp of data.employees) {
      const employeeId = employeeNameToId.get(normalize(emp.employee_name))
      if (!employeeId) {
        failures.push({ employee: emp.employee_name, reason: 'Employee not found in Xero' })
        continue
      }

      // Validate regions (apply mapping before lookup)
      const missingRegion = emp.daily_entries.find(d => {
        const inputRegion = d.region_name
        const mappedName = normalizedRegionMapping.get(normalize(inputRegion)) || inputRegion
        const norm = normalize(mappedName)
        const simp = simplify(mappedName)
        return !(regionNameToTrackingOptionId.has(norm) || simplifiedRegionNameToTrackingOptionId.has(simp))
      })
      if (missingRegion) {
        failures.push({ employee: emp.employee_name, reason: `Region not found in Xero: ${missingRegion.region_name}` })
        continue
      }

      // Build placeholder payload grouped by date with tracking option and earnings rate
      const entriesByDate = new Map<string, Array<{ hours: number; regionTrackingOptionId: string; earningsRateId: string }>>()
      for (const d of emp.daily_entries) {
        const list = entriesByDate.get(d.entry_date) || []
        const isOvertime = d.hour_type === 'OVERTIME'
        const erName = isOvertime ? 'Overtime Hours' : 'Regular Hours'
        const erId = earningsRateNameToId.get(normalize(erName)) || (isOvertime ? defaultOvertimeEarningsRateId : defaultRegularEarningsRateId)
        if (!erId) {
          failures.push({ employee: emp.employee_name, reason: `Earnings rate not found in Xero: ${erName}` })
          continue
        }
        const inputRegion = d.region_name
        const mappedName = normalizedRegionMapping.get(normalize(inputRegion)) || inputRegion
        const norm = normalize(mappedName)
        const simp = simplify(mappedName)
        const trackingId = regionNameToTrackingOptionId.get(norm) || simplifiedRegionNameToTrackingOptionId.get(simp)
        inputRegionsRaw.add(String(inputRegion))
        inputRegionsMapped.add(String(mappedName))
        list.push({
          hours: d.hours,
          regionTrackingOptionId: trackingId!,
          earningsRateId: erId,
        })
        entriesByDate.set(d.entry_date, list)
      }

      // Prepare a preview payload matching Xero Timesheet format (UK payroll)
      const payPeriodEnd = data.pay_period_end_date
      const startDate = new Date(payPeriodEnd)
      startDate.setDate(startDate.getDate() - 6) // 7-day period ending on pay_period_end_date
      const timesheetLines = Array.from(entriesByDate.entries()).map(([date, entries]) => {
        return entries.map(e => ({
          Date: date,
          EarningsRateID: e.earningsRateId,
          NumberOfUnits: e.hours,
          TrackingItemID: e.regionTrackingOptionId,
        }))
      }).flat()

      preparedPayloads.push({
        EmployeeID: employeeId,
        StartDate: startDate.toISOString().slice(0, 10),
        EndDate: new Date(data.pay_period_end_date).toISOString().slice(0, 10),
        Status: 'DRAFT',
        TimesheetLines: timesheetLines,
      })
      
      // Mark as prepared; actual POST happens after validation for all employees
    }

    const validationPassed = failures.length === 0
    let message = validationPassed
      ? 'Timesheets validated. Creating draft timesheets in Xero...'
      : 'Some employees failed validation. Please resolve and retry.'

    // If validation passed for all, submit to Xero as Draft timesheets
    if (validationPassed) {
      for (const p of preparedPayloads) {
        // Resolve PayrollCalendarID per employee (prefer employee-level, else default)
        const perEmployeeCal = employeeIdToPayrollCalendarId.get(p.EmployeeID) || defaultPayrollCalendarId
        if (!perEmployeeCal) {
          const name = employeeIdToName.get(p.EmployeeID) || p.EmployeeID
          failures.push({ employee: name, reason: 'No PayrollCalendarID available' })
          continue
        }

        const body = {
          Timesheets: [
            {
              PayrollCalendarID: perEmployeeCal,
              EmployeeID: p.EmployeeID,
              StartDate: p.StartDate,
              EndDate: p.EndDate,
              Status: 'DRAFT',
              TimesheetLines: p.TimesheetLines,
            }
          ]
        }

        try {
          const created = await (client as any).payrollUKApi?.createTimesheets?.(tenantId, body)
            || await (client as any).payrollUKApi?.createTimesheet?.(tenantId, body)

          const name = employeeIdToName.get(p.EmployeeID) || p.EmployeeID

          // Inspect response for validation errors even on 200 responses
          const respBody: any = created?.body ?? {}
          let validationMessages: string[] = []
          try {
            const collections = Object.values(respBody).filter(Array.isArray) as any[]
            for (const coll of collections) {
              for (const item of coll) {
                if (Array.isArray(item?.ValidationErrors)) {
                  for (const ve of item.ValidationErrors) {
                    if (ve?.Message) validationMessages.push(String(ve.Message))
                  }
                }
                if (Array.isArray(item?.Warnings)) {
                  for (const w of item.Warnings) {
                    if (w?.Message) validationMessages.push(String(w.Message))
                  }
                }
              }
            }
          } catch {}

          if (validationMessages.length > 0) {
            failures.push({ employee: name, reason: validationMessages.join(' | ') })
          } else {
            successes.push({ employee: name, entries: Array.isArray(p.TimesheetLines) ? p.TimesheetLines.length : 0 })
          }
        } catch (e: any) {
          const name = employeeIdToName.get(p.EmployeeID) || p.EmployeeID
          const resp = e?.response
          const status = resp?.status
          const data = resp?.data || resp?.body || e?.body
          let reason = 'Failed to create timesheet'

          // Try to extract detailed validation messages commonly returned by Xero
          const messages: string[] = []
          try {
            if (typeof data === 'string') {
              messages.push(data)
            } else if (data && typeof data === 'object') {
              if (Array.isArray((data as any).Elements)) {
                for (const el of (data as any).Elements) {
                  if (Array.isArray(el?.ValidationErrors)) {
                    for (const ve of el.ValidationErrors) {
                      if (ve?.Message) messages.push(String(ve.Message))
                    }
                  }
                  if (Array.isArray(el?.Warnings)) {
                    for (const w of el.Warnings) {
                      if (w?.Message) messages.push(String(w.Message))
                    }
                  }
                }
              }
              if ((data as any).Message) messages.push(String((data as any).Message))
              if ((data as any).message) messages.push(String((data as any).message))
              if (messages.length === 0) {
                const compact = JSON.stringify(data)
                if (compact && compact.length < 1200) messages.push(compact)
              }
            }
          } catch {}

          if (messages.length > 0) {
            reason = (status ? `HTTP ${status}: ` : '') + messages.join(' | ')
          } else if (e?.message) {
            reason = (status ? `HTTP ${status}: ` : '') + e.message
          }

          failures.push({ employee: name, reason })
        }
      }

      message = failures.length === 0
        ? 'Draft timesheets created in Xero.'
        : 'Some timesheets failed to create in Xero.'
    }

    return NextResponse.json({
      success: failures.length === 0 && successes.length > 0,
      message,
      employees_processed: successes.length,
      employees_failed: failures.length,
      failures,
      preview: {
        employee_name_to_id_count: employeeNameToId.size,
        earnings_rate_map_count: earningsRateNameToId.size,
        region_option_map_count: regionNameToTrackingOptionId.size,
        simplified_region_option_map_count: simplifiedRegionNameToTrackingOptionId.size,
        prepared_timesheets: preparedPayloads,
        applied_region_mapping: Object.fromEntries(normalizedRegionMapping.entries()),
        input_regions_raw: Array.from(inputRegionsRaw),
        input_regions_mapped: Array.from(inputRegionsMapped),
        available_regions: availableRegionNames,
        available_earnings_rates: availableEarningsRateNames,
        selected_defaults: {
          regular: defaultRegularEarningsRateId,
          overtime: defaultOvertimeEarningsRateId,
        },
      },
      organization: authManager.getOrganizationName(),
      tenant_id: tenantId,
    })
  } catch (error: any) {
    return NextResponse.json({ message: 'Failed to post to Xero', error: error?.message || 'Unknown error' }, { status: 500 })
  }
}


