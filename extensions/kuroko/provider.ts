declare const console: { log(...args: any[]): void; info(...args: any[]): void; warn(...args: any[]): void; error(...args: any[]): void }

type Source = { name?: string; provider?: string; type?: string; quality?: string; url?: string; isM3U8?: boolean; subs?: { url?: string; label?: string }[] }
type Entry = { id: string; title: string; sub: number }

class Provider implements AnimeProvider {
    private base = this.cfg("baseUrl", "https://kuroko.cc").replace(/\/+$/, "")
    private headers = { "Sec-Fetch-Site": "same-origin" }
    private ttl = 60000
    private shape = "kuroko.cc answered in a shape this extension does not understand - it needs an update"

    getSettings(): Settings {
        return { episodeServers: ["Inazuma", "AnimeSalt", "Kuroko Server 1"], supportsDub: true }
    }

    async search(opts: SearchOptions): Promise<SearchResult[]> {
        const media = opts.media || ({} as Media)
        const audio = opts.dub ? "dub" : "sub"
        const result = (e: Entry): SearchResult => ({ id: `${e.id}$${audio}`, title: e.title, url: `${this.base}/details?id=${e.id}`, subOrDub: "both" })
        if (media.id > 0) {
            const e = await this.entry(String(media.id))
            return e ? [result(e)] : []
        }
        const q = (opts.query || "").trim()
        if (!q) return []
        return (await this.api("search", `page=api.search&q=${encodeURIComponent(Array.from(q).slice(0, 100).join(""))}`, "results")).map((r) => this.toEntry(r)).filter((e) => !!e).map((e) => result(e as Entry))
    }

    async findEpisodes(id: string): Promise<EpisodeDetails[]> {
        const [al, audio] = id.split("$")
        const e = await this.entry(al)
        if (!e) throw this.fail("episodes", "kuroko.cc no longer lists this title - search again", undefined, "not_found")
        if (e.sub < 1) throw this.fail("episodes", "kuroko.cc lists no episodes for this title yet", "info", "not_ready")
        const out: EpisodeDetails[] = []
        for (let n = 1; n <= e.sub; n++) out.push({ id: `${al}$${n}$${audio}`, number: n, url: `${this.base}/watch?id=${al}&ep=${n}` })
        return out
    }

    async findEpisodeServer(episode: EpisodeDetails, server: string): Promise<EpisodeServer> {
        const [al, num, audio] = episode.id.split("$")
        const ep = parseInt(num, 10)
        const dub = audio === "dub"
        if (server === "AnimeSalt" && !dub) throw this.fail("server", "AnimeSalt is offered for dubs only (its Japanese copy has no subtitles)", "info", "not_offered")
        const hls: { [name: string]: string } = { Inazuma: "anikoto", "Kuroko Server 1": "kuroko-1" }
        if (!hls[server] && server !== "AnimeSalt") throw this.fail("server", `${server} is not offered for this episode`, "info", "not_offered")
        const key = `kuroko:src:${al}:${ep}`
        let list = this.readCache<Source[]>(key, this.ttl)
        if (!list) {
            list = (await this.api("server", `page=api.stream&id=${encodeURIComponent(al)}&ep=${ep}`, "servers")) as Source[]
            this.writeCache(key, list)
        }
        const usable = list.filter((s) => !!s && typeof s.url === "string" && !!s.url)
        if (hls[server]) {
            const s = usable.filter((x) => x.provider === hls[server] && (x.type || "sub") === audio)[0]
            if (!s) throw this.fail("server", `${server} ${dub ? "Dub" : "Sub"} is not offered for episode ${ep}`, "info", "not_offered")
            return { server, headers: this.headers, videoSources: [{ url: this.abs(s.url as string), type: s.isM3U8 ? "m3u8" : "mp4", quality: s.quality || "auto", subtitles: this.subtitles(s.subs, dub) }] }
        }
        const seen: { [q: string]: boolean } = {}
        let langs = usable
            .filter((x) => x.provider === "animesalt" && !/\bjapanese\b/i.test(x.name || "") && this.upstream(x.url as string).indexOf("/sora/") !== -1)
            .map((x) => ({ s: x, quality: (x.name || "").replace(/^AnimeSalt\s+/i, "").replace(/\s+\d{3,4}p$/i, "").trim() || "Unknown" }))
            .filter((x) => !seen[x.quality] && (seen[x.quality] = true))
        const english = (x: { quality: string }) => /^english\b/i.test(x.quality)
        langs = langs.filter(english).concat(langs.filter((x) => !english(x)))
        if (langs.length === 0) throw this.fail("server", `AnimeSalt is not offered for episode ${ep}`, "info", "not_offered")
        return { server, headers: this.headers, videoSources: langs.map((x) => ({ url: this.abs(x.s.url as string), type: x.s.isM3U8 ? "m3u8" : "mp4", quality: x.quality, subtitles: [] })) }
    }

    private async entry(al: string): Promise<Entry | undefined> {
        const key = `kuroko:title:${al}`
        const cached = this.readCache<Entry | null>(key, 600000)
        if (cached !== undefined) return cached || undefined
        const hit = (await this.api("search", `page=api.search&ids=${encodeURIComponent(al)}`, "results")).map((r) => this.toEntry(r)).filter((e) => !!e && e.id === al)[0]
        this.writeCache(key, hit || null)
        return hit
    }

    private toEntry(r: any): Entry | undefined {
        if (!r || !/^\d+$/.test(String(r.id))) return undefined
        const aired = r.nextAiring && typeof r.nextAiring.ep === "number" && r.nextAiring.ep > 0 ? r.nextAiring.ep - 1 : Infinity
        return { id: String(r.id), title: String(r.title || r.alt || r.id), sub: typeof r.sub === "number" && r.sub > 0 ? Math.min(Math.floor(r.sub), aired) : 0 }
    }

    private upstream(u: string): string {
        const m = /\/as\/m\/([A-Za-z0-9_-]+)/.exec(u)
        const s = m ? m[1] : ""
        const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
        let bits = 0
        let n = 0
        let out = ""
        for (let i = 0; i < s.length; i++) {
            bits = ((bits << 6) | abc.indexOf(s.charAt(i))) & 0xffff
            n += 6
            if (n >= 8) {
                n -= 8
                out += String.fromCharCode((bits >> n) & 255)
            }
        }
        return out
    }

    private async api(scope: string, query: string, field: string): Promise<any[]> {
        let res: FetchResponse
        try {
            res = await fetch(`${this.base}/index.php?${query}`, { headers: { ...this.headers, Accept: "application/json" } })
        } catch (e) {
            throw this.fail(scope, `kuroko.cc ${this.net(e)}`)
        }
        let j: any
        try {
            j = JSON.parse(res.text())
        } catch (_e) {}
        if (j && j.error === "forbidden") throw this.fail(scope, "kuroko.cc refused the request (forbidden) - its request check changed, the extension needs an update", undefined, "changed")
        if (res.status === 429 || res.status === 503) throw this.fail(scope, `kuroko.cc is busy (HTTP ${res.status}) - retry in a minute`, undefined, this.httpCode(res.status))
        if (!res.ok) throw this.fail(scope, `kuroko.cc answered HTTP ${res.status}${j && j.error ? ` (${String(j.error).slice(0, 80)})` : ""}`, undefined, this.httpCode(res.status))
        if (!j || typeof j !== "object") throw this.fail(scope, this.shape, undefined, "changed")
        if (j.unaired) throw this.fail(scope, "kuroko.cc says this episode has not aired yet", "info", "not_ready")
        if (j.ok === false) throw this.fail(scope, `kuroko.cc could not load this (${String(j.error || "no reason given").slice(0, 80)}) - retry in a minute`)
        if (!Array.isArray(j[field])) throw this.fail(scope, this.shape, undefined, "changed")
        return j[field]
    }

    private abs(u: string): string {
        if (/^https?:\/\//i.test(u)) return u
        return this.base + (u.charAt(0) === "/" ? "" : "/") + u
    }

    private subtitles(subs: Source["subs"], dub: boolean): VideoSubtitle[] {
        const seen: { [url: string]: boolean } = {}
        const list = (Array.isArray(subs) ? subs : [])
            .filter((s) => !!s && typeof s.url === "string" && !!s.url)
            .map((s) => ({ url: this.abs(s.url as string), label: (s.label || "").trim() || "Unknown" }))
            .filter((s) => !seen[s.url] && (seen[s.url] = true))
        const signs = /\b(forced|signs?|songs?)\b/i
        const rank = (s: { label: string }) => (/^english\b/i.test(s.label) ? (signs.test(s.label) === dub ? (/\b(sdh|cc)\b/i.test(s.label) ? 6 : 8) : 4) : 0)
        let pick = 0
        for (let i = 1; i < list.length; i++) if (rank(list[i]) > rank(list[pick])) pick = i
        return [list[pick]]
            .concat(list.filter((_s, i) => i !== pick))
            .filter((s) => !!s)
            .slice(0, 50)
            .map((s, i) => ({ id: String(i), url: s.url, language: s.label, isDefault: i === 0 }))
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
            const line = "SEHERRv1 " + JSON.stringify({ t: Date.now(), ext: "aq-kuroko", scope: scope, msg: this.plain(message), lvl: lvl, code, retryAfter })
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
