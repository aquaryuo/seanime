declare const console: { log(...args: any[]): void; info(...args: any[]): void; warn(...args: any[]): void; error(...args: any[]): void }

type Hit = { anime_id?: string; anilist_id?: number; title?: { english?: string; romaji?: string }; subbed?: number; dubbed?: number }
type Ep = { episode_number?: number; subbed?: boolean; dubbed?: boolean; playable?: boolean; title?: string }
type Entry = { serverName?: string; dataLink?: string; dataType?: string; hardsub?: boolean }
type Video = { url: string; quality: string; subtitles: VideoSubtitle[] }

class Provider implements AnimeProvider {
    private base = this.cfg("baseUrl", "https://reanime.cz").replace(/\/+$/, "")
    private dub = this.cfg("dub", "off") === "on"
    private flix = "https://flixcloud.cc"
    private ttl = 600000

    getSettings(): Settings {
        return { episodeServers: ["HD-2"], supportsDub: this.dub }
    }

    async search(opts: SearchOptions): Promise<SearchResult[]> {
        if (opts.dub && !this.dub) return []
        const audio = opts.dub ? "dub" : "sub"
        const media = opts.media
        if (!media || !(media.id > 0)) {
            const q = (opts.query || "").trim()
            if (!q) return []
            if (/anilist\.co\/anime/i.test(q)) throw this.fail("search", "Re:ANIME is searched by title - type the anime's name instead of an AniList link")
            return (await this.find(q)).filter((r) => r && typeof r.anilist_id === "number" && r.anilist_id > 0 && this.offers(r, audio)).map((r) => this.result(r, audio, 0, ""))
        }
        const hit = await this.lookup(media.id, [media.romajiTitle, media.englishTitle, opts.query])
        if (!hit || !this.offers(hit, audio)) return []
        const cap = media.status === "FINISHED" && media.episodeCount && media.episodeCount > 0 ? media.episodeCount : 0
        return [this.result(hit, audio, cap, media.englishTitle || media.romajiTitle || "")]
    }

    async findEpisodes(id: string): Promise<EpisodeDetails[]> {
        const [al, slug, audio, cap] = id.split("$")
        if (!slug) return []
        const max = parseInt(cap, 10) || 0
        const seen: { [n: number]: boolean } = {}
        const out: EpisodeDetails[] = []
        for (const e of await this.episodes(slug)) {
            const n = e && e.episode_number
            if (typeof n !== "number" || n % 1 !== 0 || n < 1 || (max > 0 && n > max) || seen[n] || e.playable === false || !(audio === "dub" ? e.dubbed : e.subbed)) continue
            seen[n] = true
            out.push({ id: `${al}$${n}$${audio}`, number: n, url: `${this.base}/watch/${slug}?ep=${n}`, title: e.title || undefined })
        }
        return out.sort((a, b) => a.number - b.number)
    }

    async findEpisodeServer(episode: EpisodeDetails, server: string): Promise<EpisodeServer> {
        const [al, n, audio] = episode.id.split("$")
        if (server !== "HD-2") throw this.fail("server", `${server} is not offered for this episode`, undefined, "not_offered")
        if (audio === "dub" && !this.dub) throw this.fail("server", "dub is turned off in this extension's settings", undefined, "not_offered")
        const aid = (await this.entries(al, n))
            .filter((s) => s && s.dataType === audio && !s.hardsub)
            .map((s) => (String(s.dataLink || "").match(/\/e\/([A-Za-z0-9]+)/) || ["", ""])[1])
            .filter(Boolean)[0]
        if (!aid) throw this.fail("server", `${server} is not offered for this episode`, undefined, "not_offered")
        const v = await this.video(aid)
        try {
            await this.probe(v.url)
        } catch (e) {
            $store.remove(`flixcloud:video:${aid}`)
            throw e
        }
        return { server, headers: { Referer: `${this.flix}/` }, videoSources: [{ url: v.url, type: "mp4", quality: v.quality, subtitles: v.subtitles }] }
    }

    private cfg(name: string, fallback: string): string {
        try {
            const v = $getUserPreference(name)
            if (typeof v === "string" && v && v.indexOf("{{") === -1) return v
        } catch (_e) {}
        return fallback
    }

    private async getJson<T>(scope: string, what: string, url: string): Promise<T> {
        let res: FetchResponse
        try {
            res = await fetch(url, { headers: { Accept: "application/json" } })
        } catch (e) {
            throw this.fail(scope, `${what} ${this.net(e)}`)
        }
        if (!res.ok) throw this.fail(scope, `${what} answered HTTP ${res.status}`, undefined, this.httpCode(res.status))
        let data: T | null = null
        try {
            data = res.json<T>()
        } catch (_e) {}
        if (!data || typeof data !== "object") throw this.fail(scope, `${what} answered something other than JSON - this extension needs an update`, undefined, "changed")
        return data
    }

    private offers(hit: Hit, audio: string): boolean {
        const count = audio === "dub" ? hit.dubbed : hit.subbed
        return !!hit.anime_id && !(typeof count === "number" && count <= 0)
    }

    private result(hit: Hit, audio: SubOrDub, cap: number, fallback: string): SearchResult {
        return {
            id: `${hit.anilist_id}$${hit.anime_id}$${audio}$${cap}`,
            title: (hit.title && (hit.title.english || hit.title.romaji)) || fallback || String(hit.anime_id),
            url: `${this.base}/anime/${hit.anime_id}`,
            subOrDub: audio,
        }
    }

    private async find(q: string): Promise<Hit[]> {
        const data = await this.getJson<{ results?: Hit[] }>("search", "Re:ANIME search", `${this.base}/api/v1/search?q=${encodeURIComponent(q)}`)
        if (!Array.isArray(data.results)) throw this.fail("search", "Re:ANIME search came in a shape this extension does not understand - it needs an update", undefined, "changed")
        return data.results
    }

    private async lookup(al: number, titles: (string | undefined)[]): Promise<Hit | undefined> {
        const key = `flixcloud:hit:${al}`
        const cached = this.readCache<Hit>(key)
        if (cached) return cached
        const queries = titles.map((t) => (t || "").trim()).filter((t, i, a) => t && a.indexOf(t) === i)
        for (const q of queries) {
            const hit = (await this.find(q)).filter((r) => r && r.anilist_id === al)[0]
            if (hit) {
                this.writeCache(key, hit)
                return hit
            }
        }
        return undefined
    }

    private async episodes(slug: string): Promise<Ep[]> {
        const key = `flixcloud:eps:${slug}`
        const cached = this.readCache<Ep[]>(key)
        if (cached) return cached
        const data = await this.getJson<{ data?: Ep[] }>("episodes", "Re:ANIME's episode list", `${this.base}/api/v1/anime/${encodeURIComponent(slug)}/episodes?limit=2000`)
        if (!Array.isArray(data.data)) throw this.fail("episodes", "Re:ANIME's episode list came in a shape this extension does not understand - it needs an update", undefined, "changed")
        this.writeCache(key, data.data)
        return data.data
    }

    private async entries(al: string, n: string): Promise<Entry[]> {
        const key = `flixcloud:flix:${al}:${n}`
        const cached = this.readCache<Entry[]>(key)
        if (cached) return cached
        const data = await this.getJson<{ servers?: Entry[] }>("server", "Re:ANIME's server list", `${this.base}/api/flix/${al}/${n}`)
        if (!Array.isArray(data.servers)) throw this.fail("server", "Re:ANIME's server list came in a shape this extension does not understand - it needs an update", undefined, "changed")
        if (data.servers.length > 0) this.writeCache(key, data.servers)
        return data.servers
    }

    private async video(aid: string): Promise<Video> {
        const key = `flixcloud:video:${aid}`
        const cached = this.readCache<Video>(key)
        if (cached) return cached
        const data = await this.getJson<{ nodes?: ({ type?: string; status?: number; data?: any[] } | null)[] }>("server", "FlixCloud", `${this.flix}/d/${aid}/__data.json?v=2`)
        const node = Array.isArray(data.nodes) ? data.nodes[1] : null
        const a = node && Array.isArray(node.data) ? node.data : []
        const root = a[0] || {}
        const vid = a[root.video] || {}
        const dl = a[root.download] || {}
        const fileId = a[vid.fileId]
        const host = a[dl.base]
        const token = a[dl.token]
        if (node && node.type === "error" && node.status === 404) throw this.fail("server", "HD-2: FlixCloud no longer has this video", undefined, "not_offered")
        if (node && node.type === "error") throw this.fail("server", `HD-2: FlixCloud's video page failed (${node.status || 500}) - retry in a minute`, undefined, this.httpCode(node.status || 500))
        if (!token && a[dl.siteKey]) throw this.fail("server", "HD-2: FlixCloud now asks for a captcha before it gives out a video link, so this extension cannot play it", undefined, "blocked")
        if (typeof fileId !== "string" || !/^[\w-]+$/.test(fileId) || typeof host !== "string" || !/^https:\/\/[\w.-]+$/.test(host) || typeof token !== "string" || !token) {
            throw this.fail("server", "HD-2: FlixCloud's video page came in a shape this extension does not understand - it needs an update", undefined, "changed")
        }
        const subs = await this.subtitles(aid, a[vid.hasSubtitles] === true)
        const out = { url: `${host}/download/${fileId}?token=${encodeURIComponent(token)}`, quality: typeof a[vid.resolution] === "string" ? a[vid.resolution] : "default", subtitles: subs.list }
        if (subs.ok) this.writeCache(key, out)
        else this.reportError("server", "HD-2: FlixCloud's player page gave no subtitle list - playing without subtitles")
        return out
    }

    private async subtitles(aid: string, expected: boolean): Promise<{ list: VideoSubtitle[]; ok: boolean }> {
        let page = ""
        try {
            const res = await fetch(`${this.flix}/e/${aid}?v=2`, { headers: { Referer: `${this.base}/` } })
            if (res.ok) page = res.text()
        } catch (_e) {}
        const all: VideoSubtitle[] = []
        const seen: { [u: string]: boolean } = {}
        const re = /\{url:"(https:\/\/[^"\\]+)",language:"((?:[^"\\]|\\.)*)",format:"(\w*)",default:(true|false|!0|!1)\}/g
        let found = 0
        for (let m = re.exec(page); m; m = re.exec(page)) {
            found++
            if (seen[m[1]] || !/^(ass|ssa|srt|vtt)$/i.test(m[3])) continue
            seen[m[1]] = true
            const language = m[2].replace(/\\(.)/g, "$1").replace(/\s*\(Track \d+ \(\w+\)\)/i, "").trim() || "Unknown"
            all.push({ id: "", url: m[1], language, isDefault: m[4] === "true" || m[4] === "!0" })
        }
        const english = all.filter((s) => /^english/i.test(s.language))
        const pick = all.filter((s) => s.isDefault)[0] || english.filter((s) => !/signs|songs|forced/i.test(s.language))[0] || english[0] || all[0]
        const list = (pick ? [pick].concat(all.filter((s) => s !== pick)) : []).slice(0, 50).map((s, i) => ({ id: String(i), url: s.url, language: s.language, isDefault: s === pick }))
        return { list, ok: page !== "" && !(expected && found === 0) }
    }

    private async probe(url: string, wait = true): Promise<void> {
        let res: FetchResponse
        try {
            res = await fetch(url, { headers: { Range: "bytes=0-3", Referer: `${this.flix}/` } })
        } catch (e) {
            throw this.fail("server", `HD-2: FlixCloud's download server ${this.net(e)}`)
        }
        const head = res.text()
        if ((res.status === 206 || res.status === 200) && head.charCodeAt(0) === 0x1a && head.charAt(1) === "E") return
        if (res.status === 429 || /rate limited/i.test(head)) throw this.fail("server", "HD-2: FlixCloud's download server is over its daily request limit; it usually recovers at 00:00 UTC", undefined, "rate_limited", Math.min(3600, 86400 - (Math.floor(Date.now() / 1000) % 86400)))
        const job = res.status === 202 && /"progress_url"\s*:/.test(head)
        if (job && wait) {
            let progress = ""
            try {
                progress = (await fetch(url.replace("?", "/progress?"), { headers: { Accept: "text/event-stream", Referer: `${this.flix}/` } })).text()
            } catch (_e) {}
            if (/"status"\s*:\s*"failed"/.test(progress)) throw this.fail("server", "HD-2: FlixCloud could not prepare this video")
            return this.probe(url, false)
        }
        if (job) throw this.fail("server", "HD-2: FlixCloud is still preparing this video - retry in a minute", undefined, "not_ready", 60)
        throw this.fail("server", `HD-2: FlixCloud's download link answered HTTP ${res.status} without a video`, undefined, res.status >= 500 ? "unavailable" : undefined)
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
            const line = "SEHERRv1 " + JSON.stringify({ t: Date.now(), ext: "aq-flixcloud", scope: scope, msg: this.plain(message), lvl: lvl, code, retryAfter })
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

    private readCache<T>(key: string): T | undefined {
        const entry = $store.get<{ at: number; data: T }>(key)
        if (entry && Date.now() - entry.at < this.ttl) return entry.data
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
