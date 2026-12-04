export default function AppHeader() {
  return (
    <header className="sticky top-0 z-20 border-b border-slate-800 bg-slate-950/95 backdrop-blur">
      <div className="mx-auto flex h-14 max-w-7xl items-center justify-between px-4 sm:px-6 lg:px-8">
        <div className="flex items-center gap-3">
          <img src="/favicon.svg" alt="" className="size-7" />
          <span className="text-base font-semibold tracking-tight text-white">RepoMind</span>
          <span className="hidden border-l border-slate-700 pl-3 text-xs text-slate-500 sm:inline">Engineering workspace</span>
        </div>
        <span className="font-mono text-[10px] uppercase tracking-wider text-slate-500">GitHub · Ollama local</span>
      </div>
    </header>
  )
}
