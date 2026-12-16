import { useMemo, useRef, useState } from 'react'
import {
  ChevronLeft,
  ChevronRight,
  Film,
  Keyboard,
  Play,
  Volume2,
  Captions,
} from 'lucide-react'
import { SiteLayout } from '../components/SiteLayout'
import { withBase } from '../lib/paths'
import {
  FEATURED_TOURS,
  STORYBOARDS,
  STORYBOARD_CATEGORIES,
  type StoryboardCategory,
} from '../data/storyboards'

export function FeaturesPage() {
  const [selectedCategory, setSelectedCategory] = useState<'All' | StoryboardCategory>('All')
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const activeId = selectedId ?? FEATURED_TOURS[0].id
  const [showTranscript, setShowTranscript] = useState<boolean>(true)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const theaterRef = useRef<HTMLElement | null>(null)

  const filteredStoryboards = useMemo(() => {
    if (selectedCategory === 'All') return STORYBOARDS
    return STORYBOARDS.filter((sb) => sb.category === selectedCategory)
  }, [selectedCategory])

  const activeStoryboard = useMemo(
    () => STORYBOARDS.find((sb) => sb.id === activeId) ?? STORYBOARDS[0],
    [activeId],
  )

  const activeIndex = STORYBOARDS.findIndex((sb) => sb.id === activeStoryboard.id)

  const selectStoryboard = (id: number, scrollToTheater = false) => {
    setSelectedId(id)
    if (scrollToTheater && theaterRef.current) {
      theaterRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
    if (id === activeId) {
      videoRef.current?.play().catch(() => {})
    }
  }

  const goPrev = () => {
    const prev = STORYBOARDS[(activeIndex - 1 + STORYBOARDS.length) % STORYBOARDS.length]
    selectStoryboard(prev.id)
  }

  const goNext = () => {
    const next = STORYBOARDS[(activeIndex + 1) % STORYBOARDS.length]
    selectStoryboard(next.id)
  }

  return (
    <SiteLayout activePage="features">
      {/* Header */}
      <section className="border-b border-line subtle-grid">
        <div className="max-w-6xl mx-auto px-5 sm:px-8 py-8 sm:py-10">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-pine-soft text-pine-ink text-xs font-semibold tracking-wide mb-5">
            <Film className="w-3.5 h-3.5" />
            {STORYBOARDS.length} NARRATED WALKTHROUGHS
          </div>
          <h1 className="font-display text-4xl sm:text-6xl text-ink leading-[1.06] max-w-3xl">
            See <span className="italic text-pine">SuiteMail</span> in action
          </h1>
          <p className="mt-3 text-base sm:text-lg text-ink-muted leading-relaxed">
            Write a mail rule in plain English, label messages by meaning, or read all your inboxes together.
          </p>
        </div>
      </section>

      {/* Featured Interactive Theater */}
      <section ref={theaterRef} className="max-w-6xl mx-auto px-5 sm:px-8 pt-6 pb-8 scroll-mt-20">
        <div className="grid sm:grid-cols-3 gap-2 mb-4" role="group" aria-label="Featured walkthroughs">
          {FEATURED_TOURS.map((tour, index) => (
            <button
              key={tour.id}
              type="button"
              aria-pressed={activeId === tour.id}
              onClick={() => selectStoryboard(tour.id, true)}
              className={`flex items-center gap-3 rounded-xl border px-4 py-3 text-left text-sm font-semibold transition-colors ${
                activeId === tour.id
                  ? 'border-pine bg-pine-soft text-pine-ink'
                  : 'border-line bg-surface text-ink hover:border-pine'
              }`}
            >
              <span className="font-mono text-xs opacity-70">0{index + 1}</span>
              {tour.title}
              <Play className="ml-auto h-4 w-4 shrink-0" />
            </button>
          ))}
        </div>
        <div className="rounded-2xl bg-studio text-white p-5 sm:p-8 shadow-xl ring-1 ring-ink/10">
          <div className="flex flex-col gap-6">
            {/* Desktop-window Video Player (16:10) */}
            <div className="w-full rounded-xl bg-black ring-1 ring-white/15 shadow-2xl overflow-hidden">
              <div className="flex items-center gap-1.5 px-3.5 py-2.5 bg-white/10 border-b border-white/10" aria-hidden="true">
                <span className="w-2.5 h-2.5 rounded-full bg-white/25" />
                <span className="w-2.5 h-2.5 rounded-full bg-white/25" />
                <span className="w-2.5 h-2.5 rounded-full bg-white/25" />
                <span className="ml-3 text-[11px] font-mono text-white/55 truncate">
                  SuiteMail — {activeStoryboard.title}
                </span>
                <span className="ml-auto inline-flex items-center gap-1.5 shrink-0 text-[11px] font-mono text-emerald-300">
                  <Volume2 className="w-3.5 h-3.5" />
                  <span className="hidden sm:inline">Sound on — use the speaker control to adjust</span>
                  <span className="sm:hidden">Sound on</span>
                </span>
              </div>
              <div className="bg-black aspect-[16/10]">
                <video
                  key={activeId}
                  ref={videoRef}
                  autoPlay={selectedId !== null}
                  controls
                  playsInline
                  preload="metadata"
                  poster={withBase(
                    `videos/storyboards/posters/${activeStoryboard.videoFile.replace(/\.mp4$/, '.jpg')}`,
                  )}
                  className="w-full h-full object-contain bg-black"
                  src={withBase(`videos/storyboards/${activeStoryboard.videoFile}`)}
                >
                  Your browser does not support HTML5 video playback.
                </video>
              </div>
            </div>

            {/* Active Storyboard Details & Narration */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 lg:gap-8">
              <div>
                <div className="flex flex-wrap items-center gap-2.5 text-xs font-mono text-emerald-300 mb-3">
                  <span className="px-2.5 py-1 rounded-full bg-white/10">
                    STORYBOARD {String(activeIndex + 1).padStart(2, '0')} / {STORYBOARDS.length}
                  </span>
                  <span className="px-2.5 py-1 rounded-full bg-emerald-500/15 text-emerald-200">
                    {activeStoryboard.category}
                  </span>
                  <span className="inline-flex items-center gap-1.5 text-white/70">
                    <Volume2 className="w-3.5 h-3.5" />
                    Narrated
                  </span>
                </div>

                <h2 className="font-display text-3xl sm:text-4xl text-white">
                  {activeStoryboard.title}
                </h2>
                <p className="mt-3 text-base text-white/80 leading-relaxed">
                  {activeStoryboard.summary}
                </p>

                {activeStoryboard.shortcutHint && (
                  <div className="mt-4 inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-white/10 text-xs font-mono text-white/85">
                    <Keyboard className="w-3.5 h-3.5 text-emerald-300" />
                    Desktop shortcut: {activeStoryboard.shortcutHint}
                  </div>
                )}
              </div>

              {/* Narration Transcript */}
              <div className="rounded-xl bg-studio-card border border-white/10 p-4 self-start">
                <button
                  type="button"
                  onClick={() => setShowTranscript((v) => !v)}
                  className="w-full flex items-center justify-between text-xs font-mono uppercase tracking-wider text-white/65 hover:text-white transition-colors"
                >
                  <span className="inline-flex items-center gap-2">
                    <Captions className="w-4 h-4 text-emerald-300" />
                    Narration Transcript
                  </span>
                  <span>{showTranscript ? 'Hide' : 'Show'}</span>
                </button>
                {showTranscript && (
                  <p className="mt-3 text-sm text-white/85 leading-relaxed">
                    “{activeStoryboard.narration}”
                  </p>
                )}
              </div>
            </div>

            {/* Prev / Next Controls */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-4 border-t border-white/10">
              <button
                type="button"
                onClick={goPrev}
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-white/10 hover:bg-white/15 text-sm font-medium text-white transition-colors"
              >
                <ChevronLeft className="w-4 h-4" />
                Previous Storyboard
              </button>
              <button
                type="button"
                onClick={goNext}
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-pine hover:bg-pine-dark text-sm font-semibold text-white transition-colors"
              >
                Next Storyboard
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Category Filter + Full Storyboard Gallery */}
      <section className="max-w-6xl mx-auto px-5 sm:px-8 py-10">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 mb-8">
          <h2 className="font-display text-2xl sm:text-3xl text-ink">
            All Storyboards ({filteredStoryboards.length})
          </h2>

          <div className="flex flex-wrap gap-2" role="tablist" aria-label="Filter storyboards by category">
            {STORYBOARD_CATEGORIES.map((category) => {
              const isSelected = category === selectedCategory
              return (
                <button
                  key={category}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  onClick={() => setSelectedCategory(category)}
                  className={`px-3.5 py-1.5 rounded-full text-xs font-semibold transition-colors ${
                    isSelected
                      ? 'bg-pine text-white'
                      : 'bg-surface border border-line text-ink-muted hover:border-pine hover:text-pine'
                  }`}
                >
                  {category}
                </button>
              )
            })}
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          {filteredStoryboards.map((sb) => {
            const isActive = sb.id === activeStoryboard.id
            return (
              <article
                key={sb.id}
                className={`rounded-2xl border bg-surface overflow-hidden flex flex-col transition-all ${
                  isActive
                    ? 'border-pine ring-2 ring-pine/20 shadow-md'
                    : 'border-line hover:border-line-strong hover:shadow-sm'
                }`}
              >
                <div className="relative bg-studio p-3">
                  <div className="w-full rounded-lg overflow-hidden bg-black aspect-[16/10] ring-1 ring-white/10">
                    <video
                      controls
                      playsInline
                      preload="none"
                      poster={withBase(
                        `videos/storyboards/posters/${sb.videoFile.replace(/\.mp4$/, '.jpg')}`,
                      )}
                      className="w-full h-full object-contain bg-black"
                      src={withBase(`videos/storyboards/${sb.videoFile}`)}
                    />
                  </div>
                  <span className="absolute top-5 left-5 px-2 py-0.5 rounded-md bg-black/70 text-[11px] font-mono text-emerald-300">
                    #{String(STORYBOARDS.indexOf(sb) + 1).padStart(2, '0')}
                  </span>
                </div>

                <div className="p-4 flex-1 flex flex-col justify-between">
                  <div>
                    <p className="text-[11px] font-mono uppercase tracking-wider text-pine font-semibold">
                      {sb.category}
                    </p>
                    <h3 className="mt-1 text-base font-bold text-ink leading-snug">
                      {sb.title}
                    </h3>
                    <p className="mt-1.5 text-xs text-ink-muted leading-relaxed">
                      {sb.summary}
                    </p>
                  </div>

                  <button
                    type="button"
                    onClick={() => selectStoryboard(sb.id, true)}
                    className={`mt-4 w-full inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg text-xs font-semibold transition-colors ${
                      isActive
                        ? 'bg-pine text-white'
                        : 'bg-paper-alt text-ink hover:bg-pine-soft hover:text-pine-ink'
                    }`}
                  >
                    <Play className="w-3.5 h-3.5 fill-current" />
                    {isActive ? 'Play in Theater' : 'Watch in Theater'}
                  </button>
                </div>
              </article>
            )
          })}
        </div>
      </section>
    </SiteLayout>
  )
}
