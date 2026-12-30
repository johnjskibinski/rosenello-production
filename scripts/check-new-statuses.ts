// Read-only: shows what LP returns for the newly added status codes. Writes nothing.
import { lpPost } from '../src/lib/lpClient'

async function main() {
  for (const code of ['IS', 'WD', '*']) {
    const res = await lpPost('Customers/GetJobStatusChanges', {
      jbs_id: code, startdate: '2020-01-01', enddate: '2099-12-31',
      PageSize: '250', StartIndex: '1', sortorder: '1',
    })
    const rows: any[] = Array.isArray(res) ? res : res ? [res] : []
    const match = rows.filter(r => r.jbs_id === code)
    console.log(`\n${code}: ${match.length} jobs (${rows.length - match.length} rows with another status)`)
    console.log(match.map(r => `${r.lastname} #${r.job_id}`).join(', '))
  }
}

main().catch(e => { console.error(e); process.exit(1) })
