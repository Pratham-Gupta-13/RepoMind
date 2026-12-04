import { useMemo, useState } from 'react'

import {
  buildImpactReportHtml,
  buildImpactReportMarkdown,
  createImpactReportSections,
  getImpactReportFilename,
} from '../lib/impact-report.js'

function download(filename, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export default function ImpactReport({ repository, impact, recommendations, scenarios }) {
  const [message, setMessage] = useState('')
  const ready = Boolean(impact && recommendations)
  const sections = useMemo(
    () => ready ? createImpactReportSections({ repository, impact, recommendations, scenarios }) : [],
    [repository, impact, recommendations, scenarios, ready],
  )

  function exportHtml(print = false) {
    const documentText = buildImpactReportHtml(repository, sections)
    if (print) {
      const preview = window.open('', '_blank')
      if (!preview) {
        setMessage('Allow pop-ups for this page to open the print view.')
        return
      }
      preview.document.open()
      const printScript = '<script>window.addEventListener("load",()=>window.print())</scr' + 'ipt>'
      preview.document.write(documentText.replace('</body>', `${printScript}</body>`))
      preview.document.close()
      setMessage('Print view opened. Choose Save as PDF in the browser print dialog.')
      return
    }
    download(getImpactReportFilename('html'), documentText, 'text/html;charset=utf-8')
    setMessage('HTML report downloaded.')
  }

  return (
    <section className="mt-6 border-t border-slate-800 pt-5" aria-labelledby="impact-report-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h4 id="impact-report-title" className="text-sm font-medium text-white">Impact report</h4>
          <p className="mt-1 max-w-2xl text-sm leading-6 text-slate-400">
            Export the current comparison, dependency analysis, test recommendations and any candidate scenarios.
          </p>
        </div>
        <span className={`rounded-full px-2.5 py-1 text-xs font-medium ${ready ? 'bg-emerald-950 text-emerald-200' : 'bg-slate-800 text-slate-400'}`}>
          {ready ? 'Ready to export' : 'Run impact analysis and recommendations'}
        </span>
      </div>
      {ready && (
        <>
          <div className="mt-4 grid gap-2 sm:grid-cols-3">
            <button type="button" onClick={() => download(getImpactReportFilename('markdown'), buildImpactReportMarkdown(sections), 'text/markdown;charset=utf-8')} className="rounded-lg border border-slate-700 px-3 py-2 text-sm text-slate-200 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-cyan-400">Download Markdown</button>
            <button type="button" onClick={() => exportHtml(false)} className="rounded-lg border border-slate-700 px-3 py-2 text-sm text-slate-200 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-cyan-400">Download HTML</button>
            <button type="button" onClick={() => exportHtml(true)} className="rounded-lg border border-slate-700 px-3 py-2 text-sm text-slate-200 hover:bg-slate-800 focus-visible:outline-2 focus-visible:outline-cyan-400">Print / Save as PDF</button>
          </div>
          <details className="mt-4 rounded-lg border border-slate-800 bg-slate-950/60 p-4">
            <summary className="cursor-pointer text-sm font-medium text-slate-200">Preview report contents</summary>
            <div className="mt-3 space-y-4">
              {sections.map(([heading, items]) => (
                <div key={heading}>
                  <h5 className="text-xs font-semibold uppercase tracking-wide text-cyan-200">{heading}</h5>
                  <ul className="mt-1 list-inside list-disc space-y-1 text-xs leading-5 text-slate-300">
                    {items.map((item, index) => <li className="break-words" key={`${index}:${item}`}>{item}</li>)}
                  </ul>
                </div>
              ))}
            </div>
          </details>
          {message && <p role="status" className="mt-2 text-xs text-slate-400">{message}</p>}
        </>
      )}
    </section>
  )
}
