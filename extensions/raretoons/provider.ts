declare const console: { log(...args: any[]): void; info(...args: any[]): void; warn(...args: any[]): void; error(...args: any[]): void }

type Post = { id: number; title: string; link: string }
type Name = { name: string; extra: string; season: number; movie: boolean; year: number; skip: boolean }
type Link = { ep: number; file: string; quality: string; audio: string }
type Page = { title: string; link: string; year: number; links: Link[]; names: { [ep: string]: string } }

class Provider implements AnimeProvider {
    private base = this.cfg("baseUrl", "https://www.rareanimes.foo").replace(/\/+$/, "")
    private drain = "https://pixeldrain.com"
    private ttl = 600000
    private shape = "Rare Toons answered in a shape this extension does not understand - it needs an update"

    getSettings(): Settings {
        return { episodeServers: ["Pixeldrain"], supportsDub: true }
    }

    async search(opts: SearchOptions): Promise<SearchResult[]> {
        const media = opts.media || ({} as Media)
        const audio = opts.dub ? "dub" : "sub"
        const result = (p: Post, cap: number): SearchResult => ({ id: `${p.id}$${audio}$${cap}`, title: this.label(p.title), url: p.link, subOrDub: audio })
        if (!(media.id > 0)) return (await this.posts(opts.query || "")).filter((p) => !this.parseName(p.title).skip).slice(0, 30).map((p) => result(p, 0))
        const titles = this.titles(media)
        const queries: string[] = []
        for (const t of titles) {
            const q = this.words(this.split(t).base)
            if (q && queries.indexOf(q) === -1) queries.push(q)
        }
        const count = media.episodeCount || 0
        const started = (media.startDate && media.startDate.year) || 0
        const long = count > 100 || (!count && started > 0 && started < new Date().getFullYear() - 2)
        const seen: { [id: number]: boolean } = {}
        for (const q of queries.slice(0, 3)) {
            const hits = (await this.posts(q)).filter((p) => !seen[p.id] && (seen[p.id] = true) && this.matches(this.parseName(p.title), media, titles))
            for (const p of hits.slice(0, 4)) {
                const page = await this.page(p.id)
                if (long && !this.parseName(p.title).movie && Math.abs(page.year - started) > 1) continue
                if (page.links.some((l) => l.audio === audio && (!count || l.ep <= count))) return [result(p, count)]
            }
        }
        return []
    }

    async findEpisodes(id: string): Promise<EpisodeDetails[]> {
        const [post, audio, cap] = id.split("$")
        const page = await this.page(parseInt(post, 10))
        const max = parseInt(cap, 10) || Infinity
        const seen: { [ep: number]: boolean } = {}
        const out = page.links
            .filter((l) => l.audio === audio && l.ep <= max && !seen[l.ep] && (seen[l.ep] = true))
            .map((l) => ({ id: `${post}$${audio}$${l.ep}`, number: l.ep, url: page.link, title: page.names[l.ep] || undefined }))
            .sort((a, b) => a.number - b.number)
        if (out.length === 0) throw this.fail("episodes", `Rare Toons has no ${audio} episodes on Pixeldrain for this title`, "info", "not_offered")
        return out
    }

    async findEpisodeServer(episode: EpisodeDetails, server: string): Promise<EpisodeServer> {
        if (server !== "Pixeldrain") throw this.fail("server", `${server} is not offered for this episode`, "info", "not_offered")
        const [post, audio, num] = episode.id.split("$")
        const page = await this.page(parseInt(post, 10))
        const links = page.links.filter((l) => l.audio === audio && l.ep === parseInt(num, 10)).slice(0, 8)
        if (links.length === 0) throw this.fail("server", "Rare Toons no longer lists this episode - refresh the episode list", "info", "not_found")
        const states = await Promise.all(links.map((l) => this.check(l.file)))
        const live = links.filter((_l, i) => states[i] === "")
        const why = states.filter((x) => !/was removed/.test(x))[0] || states[0]
        if (live.length === 0) throw this.fail("server", why, /was removed/.test(why) ? "info" : undefined, /was removed/.test(why) ? "not_offered" : /limiting requests/.test(why) ? "rate_limited" : /limiting this file/.test(why) ? "not_ready" : undefined, /limiting this file/.test(why) ? 3600 : undefined)
        return { server, headers: {}, videoSources: live.map((l) => ({ url: `${this.drain}/api/file/${l.file}`, type: "mp4", quality: l.quality, subtitles: [] })) }
    }

    private async check(file: string): Promise<string> {
        let res: FetchResponse
        try {
            res = await fetch(`${this.drain}/api/file/${file}/info`)
        } catch (e) {
            return `Pixeldrain ${this.net(e)}`
        }
        let j: any
        try {
            j = JSON.parse(res.text())
        } catch (_e) {}
        if (res.status === 404 || (j && j.value === "not_found")) return "This episode was removed from Pixeldrain"
        if (res.status === 429) return "Pixeldrain is limiting requests (HTTP 429) - retry later"
        if (!res.ok || !j) return `Pixeldrain answered HTTP ${res.status}`
        if (j.availability) return /limit|captcha/i.test(String(j.availability)) ? "Pixeldrain is limiting this file right now - retry later" : `Pixeldrain does not serve this file (${String(j.availability).slice(0, 60)})`
        return ""
    }

    private titles(media: Media): string[] {
        return [media.englishTitle, media.romajiTitle]
            .concat(media.synonyms || [])
            .map((t) => (t || "").trim())
            .filter((t, i, a) => this.norm(t).length >= 3 && a.indexOf(t) === i)
    }

    private split(title: string): { base: string; season: number; part: number } {
        const roman: { [r: string]: number } = { II: 2, III: 3, IV: 4, V: 5, VI: 6 }
        let season = 0
        let part = 0
        const base = title
            .replace(/[\s:,-]*\b(?:part|cour)\s*(\d+)\b/i, (_m, n) => ((part = parseInt(n, 10)), ""))
            .replace(/[\s:,-]*\((?:19|20)\d\d\)/, "")
            .replace(/[\s:,-]*\b(?:season\s*(\d+)|(\d+)(?:st|nd|rd|th)\s+season|S(\d+)$)/i, (_m, a, b, c) => ((season = parseInt(a || b || c, 10)), ""))
            .replace(/\s+(II|III|IV|V|VI)$/, (_m, r) => ((season = season || roman[r]), ""))
            .replace(/([a-z!?])\s+([2-9])$/i, (_m, c, n) => ((season = season || parseInt(n, 10)), c))
        return { base: base.trim(), season, part }
    }

    private parseName(raw: string): Name {
        const year = /\(((?:19|20)\d\d)\)/.exec(raw)
        const movie = /\bmovie\b/i.test(raw) && !/\bseason\b/i.test(raw)
        const t = raw
            .replace(/\(((?:19|20)\d\d)[^)]*\)/g, " ")
            .split(/\s+(?:[-–]\s*)?(?:(?:Special\s+)?Epi?s[io]+des?\b|(?:Hindi|Tamil|Telugu)\b|English\s+(?:Dub|Sub|Download)|(?:Watch\s+)?Download\b)/i)[0]
            .replace(/\s+Movie\s*$/i, "")
        const s = /\bSeason\s*0*(\d+)/i.exec(t)
        const skip = /\bSeasons?\s*\d+\s*(?:[-–&]|to)\s*\d|\bAll\s+Seasons?\b/i.test(raw)
        return { name: s ? t.slice(0, s.index) : t, extra: s ? t.slice(s.index + s[0].length) : "", season: s ? parseInt(s[1], 10) : 0, movie, year: year ? parseInt(year[1], 10) : 0, skip }
    }

    private matches(p: Name, media: Media, titles: string[]): boolean {
        const film = media.format === "MOVIE"
        const start = (media.startDate && media.startDate.year) || 0
        if (p.skip || (media.format && /^TV/.test(media.format) && p.movie) || (film && p.season > 0)) return false
        if (p.year && start && Math.abs(p.year - start) > 1 && (p.movie || film)) return false
        const name = this.norm(p.name)
        const extra = this.norm(p.extra)
        const parts = titles.map((t) => this.split(t))
        if (name.length < 3 || parts.some((x) => x.part > 1)) return false
        const season = Math.max(...parts.map((x) => x.season)) || 1
        return titles.some((t, i) => {
            const full = this.norm(t)
            if (!p.season) return name === full
            if (extra.length >= 5 && full.indexOf(name) === 0 && full.length > name.length && full.slice(-extra.length) === extra) return true
            return p.season === season && name === this.norm(parts[i].base)
        })
    }

    private norm(s: string): string {
        return (s || "").toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "")
    }

    private words(s: string): string {
        return (s || "").replace(/[^A-Za-z0-9]+/g, " ").trim().split(" ").filter((w) => w.length > 1).slice(0, 5).join(" ")
    }

    private label(title: string): string {
        return title.replace(/\s+(?:Watch\s+)?Download\b.*$/i, "").trim() || title
    }

    private async posts(query: string): Promise<Post[]> {
        const q = this.words(query)
        if (!q) return []
        const key = `raretoons:q:${q.toLowerCase()}`
        const cached = this.readCache<Post[]>(key, this.ttl)
        if (cached) return cached
        const j = await this.api("search", `posts?search=${encodeURIComponent(q)}&per_page=100&_fields=id,title,link`)
        if (!Array.isArray(j)) throw this.fail("search", this.shape, undefined, "changed")
        const out = j.filter((p: any) => p && typeof p.id === "number" && p.title && typeof p.title.rendered === "string").map((p: any) => ({ id: p.id, title: this.text(p.title.rendered), link: String(p.link || this.base) }))
        this.writeCache(key, out)
        return out
    }

    private async page(id: number): Promise<Page> {
        const key = `raretoons:post:${id}`
        const cached = this.readCache<Page>(key, this.ttl)
        if (cached) return cached
        const j = await this.api("episodes", `posts/${id}?_fields=id,title,link,content`)
        if (!j || !j.title || !j.content || typeof j.content.rendered !== "string") throw this.fail("episodes", this.shape, undefined, "changed")
        const title = this.text(String(j.title.rendered))
        const out = this.parsePage(title, String(j.link || this.base), j.content.rendered)
        this.writeCache(key, out)
        return out
    }

    private parsePage(title: string, link: string, html: string): Page {
        const movie = this.parseName(title).movie
        const subbed = /\bsubbed\b/i.test(title) && !/\bdubbed\b/i.test(title)
        const main = (/\b(Hindi|Tamil|Telugu|English)\b/i.exec(title) || ["", "Hindi"])[1]
        const lines = this.text(
            html
                .replace(/<a\b[^>]*href="https?:\/\/pixeldrain\.com\/u\/(\w+)[^"]*"[^>]*>([\s\S]*?)<\/a>/gi, (_m, f, t) => ` {{${f}|${t.replace(/<[^>]+>/g, "").replace(/[{}|]/g, "")}}} `)
                .replace(/<a\b[^>]*>\s*(?:WatchMult\w*|WatchNow|HubCloud|FilePress|Mega|Mediafire|GoFile|GDrive)\s*<\/a>/gi, " ")
                .replace(/<\/?(?:h\d|p|li|tr|br|div|hr)\b[^>]*>/gi, "\n")
                .replace(/<[^>]+>/g, "")
        ).split("\n")
        const out: Page = { title, link, year: 0, links: [], names: {} }
        const seen: { [k: string]: boolean } = {}
        let ep = 0
        let label = ""
        for (const line of lines) {
            const year = /Release Year:\D{0,4}((?:19|20)\d\d)/i.exec(line)
            if (year && !out.year) out.year = parseInt(year[1], 10)
            const before = line.split("{{")[0].split("[")[0].trim()
            const head = /^\W*Ep(?:isode)?\.?\s*0*(\d+)(?!\d|\s*[-–&]\s*\d+\b)\s*(?:[-–:]\s*)?(.*)$/i.exec(before)
            if (head) {
                ep = parseInt(head[1], 10)
                label = /untouched/i.test(head[2]) ? "Original" : ""
                if (!label && head[2] && !out.names[ep]) out.names[ep] = head[2].replace(/\s*(?:Hindi|Tamil|Telugu)\s*[-–]\s*$/i, "").trim().slice(0, 120)
            } else if (/\bzip\b|\bbatch\b|all episodes/i.test(before)) ep = -1
            else if (before) label = before
            const re = /\{\{(\w+)\|([^}]*)\}\}/g
            for (let m = re.exec(line); m; m = re.exec(line)) {
                const n = ep || (movie ? 1 : 0)
                if (n < 1 || /zip/i.test(m[2])) continue
                const q = this.quality(label, main)
                const audio = /\bsub(?:bed|s)?\b|\bjapanese\b/i.test(label) ? "sub" : /\bdub/i.test(label) || !subbed ? "dub" : "sub"
                const k = `${n}:${audio}:${q}`
                if (seen[k]) continue
                seen[k] = true
                out.links.push({ ep: n, file: m[1], quality: q, audio })
            }
        }
        const hindi = (l: Link) => /^Hindi\b/.test(l.quality)
        out.links = out.links.filter(hindi).concat(out.links.filter((l) => !hindi(l)))
        return out
    }

    private quality(label: string, main: string): string {
        const langs = /\b(Hindi|Tamil|Telugu|English|Japanese|Bengali|Malayalam|Kannada|Marathi|Korean|Chinese)\b/gi
        const found = label.match(langs) || [main]
        const rest = label
            .replace(langs, " ")
            .replace(/\b(?:dub(?:bed)?|sub(?:bed)?|download|watch|audio)\b/gi, " ")
            .replace(/[^A-Za-z0-9 ]+/g, " ")
            .replace(/\s+/g, " ")
            .trim()
        return found.join(" + ") + (rest && rest.length <= 20 && !/episode/i.test(rest) ? ` (${rest})` : "")
    }

    private async api(scope: string, path: string): Promise<any> {
        let res: FetchResponse
        try {
            res = await fetch(`${this.base}/wp-json/wp/v2/${path}`, { headers: { Accept: "application/json" } })
        } catch (e) {
            throw this.fail(scope, `Rare Toons ${this.net(e)}`)
        }
        if (res.status === 404) throw this.fail(scope, "Rare Toons no longer has this page - search again", undefined, "not_found")
        if (res.status === 403) throw this.fail(scope, "Rare Toons refused the request (HTTP 403)", undefined, "blocked")
        if (res.status === 429 || res.status === 503) throw this.fail(scope, `Rare Toons is busy (HTTP ${res.status}) - retry in a minute`, undefined, this.httpCode(res.status))
        if (!res.ok) throw this.fail(scope, `Rare Toons answered HTTP ${res.status}`, undefined, this.httpCode(res.status))
        try {
            return JSON.parse(res.text())
        } catch (_e) {
            throw this.fail(scope, this.shape, undefined, "changed")
        }
    }

    private text(s: string): string {
        return s
            .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(parseInt(n, 10)))
            .replace(/&nbsp;/g, " ")
            .replace(/&quot;/g, '"')
            .replace(/&lt;/g, "<")
            .replace(/&gt;/g, ">")
            .replace(/&amp;/g, "&")
    }

    private cfg(name: string, fallback: string): string {
        try {
            const v = $getUserPreference(name)
            if (typeof v === "string" && v && v.indexOf("{{") === -1) return v
        } catch (_e) {}
        return fallback
    }

    private net(e: unknown): string {
        const m = String(e instanceof Error ? e.message : (e && (e as any).message) || e).replace(/^\w+ "[^"]*": /, "")
        if (/did not answer in time|timed? ?out|deadline exceeded/i.test(m)) return "did not answer in time"
        if (/could not be found|cannot resolve|no such host|ENOTFOUND|EAI_AGAIN/i.test(m)) return "could not be found (DNS)"
        if (/TLS|SSL|certificate|x509/i.test(m)) return "failed the TLS handshake"
        return `could not be reached (${m.slice(0, 120)})`
    }

    private reportError(scope: string, message: string, lvl?: "warn" | "info", code?: string, retryAfter?: number): void {
        try {
            const line = "SEHERRv1 " + JSON.stringify({ t: Date.now(), ext: "aq-raretoons", scope: scope, msg: this.plain(message), lvl: lvl, code, retryAfter })
            if (lvl) console.warn(line)
            else console.error(line)
        } catch (_e) {}
    }

    private plain(message: string): string {
        return String(message === undefined || message === null ? "" : message)
            .replace(/…/g, "...")
            .replace(/[—–]/g, "-")
            .replace(/[‘’]/g, "'")
            .replace(/[“”]/g, '"')
            .replace(/[·•]/g, "-")
            .replace(/\s+/g, " ")
            .replace(/[^\x20-\x7e]/g, "?")
            .replace(/^ +| +$/g, "")
    }

    private httpCode(status: number): string | undefined {
        return status === 429 ? "rate_limited" : status === 401 || status === 403 ? "blocked" : status >= 500 ? "unavailable" : undefined
    }

    private fail(scope: string, message: string, lvl?: "warn" | "info", code?: string, retryAfter?: number): string {
        this.reportError(scope, message, lvl, code, retryAfter)
        return message
    }

    private readCache<T>(key: string, ttl: number): T | undefined {
        const entry = $store.get<{ at: number; data: T }>(key)
        if (entry && Date.now() - entry.at < ttl) return entry.data
        if (entry !== undefined && entry !== null) {
            try {
                $store.remove(key)
            } catch (_e) {}
        }
        return undefined
    }

    private writeCache<T>(key: string, data: T): void {
        $store.set(key, { at: Date.now(), data })
    }
}
