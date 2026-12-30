import { lpPost } from '../lib/lpClient'
import { supabase } from '../lib/supabase'
import { createMeasureSheet } from '../lib/googleSheets'
import { createOpenPhoneContact } from '../lib/openPhone'

// Must match LP: Setup > Job > Job Status. A code missing here means jobs in
// that status silently stop updating.
const OPEN_STATUSES = ['N','SN','PU','SS','MR','D','B','1','2','3','NS','SV','S','5','IS','T','WD','L','SI','CM','*']
const CLOSED_STATUSES = ['C','P','E','X','J']
const ALL_STATUSES = [...OPEN_STATUSES, ...CLOSED_STATUSES]
const MEASURE_SHEET_STATUSES = ['SN', 'PU', 'SS']

function toMoney(value: any): number {
  return parseFloat(String(value ?? '').replace(/[^0-9.-]/g, '')) || 0
}

// LP's job feed has no balance field, so work it out from the payments it sends.
function calcBalance(raw: any): number {
  const payments = Array.isArray(raw.payments) ? raw.payments : []
  const paid = payments.reduce((sum: number, p: any) => sum + toMoney(p.pmtamount), 0)
  return Math.round((toMoney(raw.grossamount) - paid) * 100) / 100
}

function mapJob(raw: any) {
  return {
    lp_job_id: parseInt(raw.job_id || raw.jobid),
    customer_first: raw.firstname || '',
    customer_last: raw.lastname || '',
    address: raw.address1 || '',
    city: raw.city || '',
    state: raw.state || '',
    zip: raw.zip || '',
    lp_status: raw.jbs_id || '',
    lp_status_label: raw.jobstatus || '',
    gross_amount: parseFloat(raw.grossamount) || 0,
    balance_due: calcBalance(raw),
    salesperson: raw.salesrepname || '',
    installer_1: raw.installer1 || '',
    installer_2: raw.installer2 || '',
    product: raw.productid || '',
    contract_date: raw.contractdate || null,
    contract_id: raw.contractid || '',
    raw_lp_data: raw,
    last_synced_at: new Date().toISOString(),
  }
}

// Open jobs LP did not return in this sync: usually a new or renamed LP status code.
async function findStaleOpenJobs(syncStartedAt: string) {
  const { data, error } = await supabase
    .from('jobs')
    .select('lp_job_id, customer_last, lp_status')
    .in('lp_status', OPEN_STATUSES)
    .lt('last_synced_at', syncStartedAt)
    .not('lp_job_id', 'is', null)
  if (error) {
    console.error('[Sync] Stale job check failed:', error)
    return []
  }
  return data || []
}

export async function syncActiveJobs() {
  const syncStartedAt = new Date().toISOString()
  let totalSynced = 0
  let totalErrors = 0
  let sheetsCreated = 0

  for (const status of ALL_STATUSES) {
    let page = 1
    let hasMore = true

    while (hasMore) {
      try {
        const result = await lpPost('Customers/GetJobStatusChanges', {
          jbs_id: status,
          startdate: '2020-01-01',
          enddate: '2099-12-31',
          PageSize: '250',
          StartIndex: String((page - 1) * 250 + 1),
          sortorder: CLOSED_STATUSES.includes(status) ? '2' : '1',
        })

        const jobs = result
        if (!jobs) { hasMore = false; break }

        const jobArray = Array.isArray(jobs) ? jobs : [jobs]
        if (jobArray.length === 0) { hasMore = false; break }

        const mapped = jobArray.map(mapJob).filter(j => !isNaN(j.lp_job_id) && j.lp_job_id > 0 && j.lp_status === status)
        if (mapped.length < jobArray.length) {
          console.warn(`[Sync] WARNING: status ${status} returned ${jobArray.length - mapped.length} rows with another status or no job ID, skipped`)
        }
        if (mapped.length === 0) { hasMore = false; break }

        console.log(`[Sync] Status ${status} page ${page}: ${mapped.length} jobs`)

        // Capture which jobs are brand new before upsert
        const batchIds = mapped.map(j => j.lp_job_id)
        const { data: alreadyExisting } = await supabase
          .from('jobs')
          .select('lp_job_id')
          .in('lp_job_id', batchIds)
        const existingIds = new Set((alreadyExisting || []).map((r: any) => r.lp_job_id))
        const newJobs = mapped.filter(j => !existingIds.has(j.lp_job_id))

        const { error } = await supabase
          .from('jobs')
          .upsert(mapped, { onConflict: 'lp_job_id' })

        if (error) {
          console.error(`Supabase upsert error for status ${status}:`, error)
          totalErrors += jobArray.length
        } else {
          totalSynced += jobArray.length

          if (MEASURE_SHEET_STATUSES.includes(status)) {
            for (const job of mapped) {
              const { data: existing } = await supabase
                .from('jobs')
                .select('measure_sheet_url')
                .eq('lp_job_id', job.lp_job_id)
                .single()

              if (existing?.measure_sheet_url) {
                console.log(`Sheet already exists for job ${job.lp_job_id}, skipping`)
                continue
              }

              const sheetId = await createMeasureSheet(job)
              if (sheetId) {
                sheetsCreated++
                const sheetUrl = `https://docs.google.com/spreadsheets/d/${sheetId}`
                await supabase
                  .from('jobs')
                  .update({ measure_sheet_url: sheetUrl })
                  .eq('lp_job_id', job.lp_job_id)
              }
            }
          }

          // OpenPhone: create contacts for new jobs only
          for (const job of newJobs) {
            const contactId = await createOpenPhoneContact(job)
            if (contactId) {
              await supabase
                .from('jobs')
                .update({ openphone_contact_id: contactId })
                .eq('lp_job_id', job.lp_job_id)
            }
          }
        }

        hasMore = jobArray.length === 250
        page++
      } catch (err) {
        console.error(`Error syncing status ${status} page ${page}:`, err)
        hasMore = false
        totalErrors++
      }
    }
  }

  const stale = await findStaleOpenJobs(syncStartedAt)
  if (stale.length > 0) {
    const names = stale.map((j: any) => `${j.customer_last} #${j.lp_job_id} (${j.lp_status})`).join(', ')
    console.warn(`[Sync] WARNING: ${stale.length} open jobs not returned by LP. Check LP job status codes: ${names}`)
  }

  return { totalSynced, totalErrors, sheetsCreated, staleOpenJobs: stale.length }
}
