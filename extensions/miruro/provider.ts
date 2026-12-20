declare const console: { log(...args: any[]): void; info(...args: any[]): void; warn(...args: any[]): void; error(...args: any[]): void }

type Sub = { language?: string; label?: string; file?: string; default?: boolean }
type Mirror = { url: string; headers: { [key: string]: string } }
type Group = { mirrors: Mirror[]; subs: Sub[] }
type Kinds = { [track: string]: Group }
type Listing = { slug: string; dub: number; episodes: { number: number; title: string }[] }
type Data = { redirect: string; gone: boolean; failed: number; page: any; chunk(v: any): any }

class Provider implements AnimeProvider {
    private base = this.cfg("baseUrl", "https://miruro.cx").replace(/\/+$/, "")
    private tracks: { [server: string]: string } = { "Soft Sub": "ssub", "Hard Sub": "sub", Dub: "dub" }
    private ttl = 300000
    private shape = "Miruro answered in a shape this extension does not understand - it needs an update"

    getSettings(): Settings {
        return { episodeServers: ["Soft Sub", "Hard Sub", "Dub"], supportsDub: true }
    }

    async search(opts: SearchOptions): Promise<SearchResult[]> {
        const media = opts.media || ({} as Media)
        const al = media.id > 0 ? String(media.id) : ""
        const mal = media.idMal && media.idMal > 0 ? String(media.idMal) : ""
        const audio = opts.dub ? "dub" : "sub"
        const dubbed = (it: any) => !!it.episode_counts && it.episode_counts.dub > 0
        const maybeDub = (it: any) => !it.episode_counts || typeof it.episode_counts.dub !== "number" || it.episode_counts.dub > 0
        const result = (it: any): SearchResult => {
            const t = it.title || {}
            return { id: `${it.id}$${audio}`, title: t.english || t.romaji || it.id, url: `${this.base}/watch/${it.id}`, subOrDub: dubbed(it) ? (it.episode_counts.sub > 0 ? "both" : "dub") : "sub" }
        }
        if (!al && !mal) return (await this.items((opts.query || "").trim())).filter((it) => !opts.dub || maybeDub(it)).map(result)
        const key = `miruro:hit:${al}:${mal}:${audio}`
        const cached = this.readCache<SearchResult[]>(key, 600000)
        if (cached) return cached
        const has = (it: any, k: string, v: string) => !!v && !!it.external_ids && Array.isArray(it.external_ids[k]) && it.external_ids[k].map(String).indexOf(v) !== -1
        const queries = [media.romajiTitle, media.englishTitle, opts.query].map((q) => (q || "").trim()).filter((q, i, a) => q && a.indexOf(q) === i)
        let out: SearchResult[] = []
        for (const q of queries.slice(0, 3)) {
            const items = await this.items(q)
            const hit = items.filter((it) => has(it, "anilist", al))[0] || items.filter((it) => has(it, "mal", mal))[0]
            if (!hit) continue
            out = opts.dub && !maybeDub(hit) ? [] : [result(hit)]
            break
        }
        this.writeCache(key, out)
        return out
    }

    private async items(q: string): Promise<any[]> {
        if (!q) return []
        const d = await this.data("search", `/search/__data.json?q=${encodeURIComponent(Array.from(q).slice(0, 200).join(""))}`)
        if (d.page && d.page.error) throw this.fail("search", `Miruro's search failed (${String(d.page.error.message || d.page.error).slice(0, 80)}) - retry in a minute`, undefined, "unavailable")
        const items = d.page ? d.chunk(d.page.items) : undefined
        if (!Array.isArray(items)) throw this.fail("search", this.shape, undefined, "changed")
        return items.filter((it) => it && typeof it.id === "string")
    }

    async findEpisodes(id: string): Promise<EpisodeDetails[]> {
        const [mid, audio] = id.split("$")
        const dub = audio === "dub"
        let l = this.readCache<Listing>(`miruro:eps:${mid}`, this.ttl)
        let first = dub && l && l.dub < 0 ? this.readCache<Kinds>(`miruro:src:${mid}:1`, this.ttl) : undefined
        if (!l || (dub && l.dub < 0 && !first)) {
            const w = await this.watch(mid, l ? l.slug : "", 1)
            l = w.listing
            first = w.kinds
        }
        const max = !dub ? Infinity : l.dub >= 0 ? l.dub : first && (first.dub || first.bee) ? Infinity : 0
        const out = l.episodes
            .filter((e) => e.number <= max)
            .map((e) => ({ id: `${mid}$${l.slug}$${e.number}$${audio}`, number: e.number, url: `${this.base}/watch/${mid}/${l.slug}?ep=${e.number}`, title: e.title || undefined }))
        if (out.length === 0) throw this.fail("episodes", `Miruro lists no ${audio} episodes for this title`, "info", l.episodes.length ? "not_offered" : "not_ready")
        return out
    }

    async findEpisodeServer(episode: EpisodeDetails, server: string): Promise<EpisodeServer> {
        const [mid, slug, num, audio] = episode.id.split("$")
        const track = this.tracks[server]
        const notOffered = `${server} is not offered for this episode`
        if (!track || (track === "dub") !== (audio === "dub")) throw this.fail("server", notOffered, "info", "not_offered")
        const ep = parseInt(num, 10)
        const kinds = this.readCache<Kinds>(`miruro:src:${mid}:${ep}`, this.ttl) || (await this.watch(mid, slug, ep)).kinds
        const groups = [kinds[track], track === "dub" ? kinds.bee : track === "ssub" ? kinds.beessub : undefined].filter((g) => !!g) as Group[]
        if (groups.length === 0) throw this.fail("server", notOffered, "info", "not_offered")
        const bad = (m: Mirror) => this.readCache<number>(`miruro:bad:${this.host(m.url)}`, 600000) === 1
        const japanese = /#EXT-X-MEDIA:(?=[^\n]*TYPE=AUDIO)(?=[^\n]*(LANGUAGE="(ja|jp|jpn|jap)\b|NAME="[^"\n]*japanese))/i
        let late = false
        let keep: [Mirror, Group] | undefined
        for (const g of groups) {
            const start = Date.now()
            for (const m of g.mirrors.filter((m) => !bad(m)).concat(g.mirrors.filter(bad))) {
                if (Date.now() - start > 6000) {
                    late = true
                    break
                }
                const master = await this.playable(m)
                if (!master) {
                    this.writeCache(`miruro:bad:${this.host(m.url)}`, 1)
                    continue
                }
                if (track !== "dub" || !japanese.test(master)) return this.answer(server, m, g, track === "dub")
                keep = keep || [m, g]
                if (g === kinds[track]) break
            }
        }
        if (keep) return this.answer(server, keep[0], keep[1], true)
        throw this.fail("server", late ? `${server}: Miruro's mirrors did not answer within 6 s` : `${server}: none of Miruro's mirrors served a playable stream`)
    }

    private async answer(server: string, m: Mirror, g: Group, dub: boolean): Promise<EpisodeServer> {
        const hosts = g.mirrors.map((x) => this.host(x.url))
        const origin = (m.url.match(/^https:\/\/[^/]+/i) || [""])[0]
        const subs = g.subs
            .filter((s) => !!s && typeof s.file === "string")
            .map((s) => ({ language: s.language, label: s.label, default: s.default, file: hosts.indexOf(this.host(s.file as string)) !== -1 ? (s.file as string).replace(/^https:\/\/[^/]+(?=\/a\/)/i, origin) : s.file }))
        let list = this.subtitles(subs, dub)
        if (dub && list[0] && /\b(forced|signs?|songs?)\b/i.test(list[0].language)) {
            const t = await this.get(list[0].url, m.headers)
            const drop = list[0].url
            if (!/^[\t\n\v\f\r ]*(\[Script Info\]|WEBVTT)/.test(t) && t.split("-->").length <= 6) list = this.subtitles(subs.filter((s) => s.file !== drop), dub)
        }
        return { server, headers: m.headers, videoSources: [{ url: m.url, type: "m3u8", quality: "auto", subtitles: list }] }
    }

    private async watch(id: string, slug: string, ep: number): Promise<{ listing: Listing; kinds: Kinds }> {
        let s = slug || $store.get<string>(`miruro:slug:${id}`) || "x"
        let d = await this.data("watch", `/watch/${id}/${s}/__data.json?ep=${ep}`)
        if (d.redirect) {
            const m = d.redirect.match(/^\/watch\/([^/?#]+)\/([^/?#]+)/)
            const to = parseInt((d.redirect.match(/[?&]ep=(\d+)/) || ["", String(ep)])[1], 10)
            if (!m || m[1] !== id) throw this.fail("watch", "Miruro no longer lists this title - search again", undefined, "not_found")
            if (to !== ep) throw this.fail("watch", `Miruro has no episode ${ep} for this title`, "info", "not_found")
            if (m[2] === s) throw this.fail("watch", this.shape, undefined, "changed")
            s = m[2]
            d = await this.data("watch", `/watch/${id}/${s}/__data.json?ep=${ep}`)
        }
        if (d.gone) throw this.fail("watch", "Miruro no longer lists this title - search again", undefined, "not_found")
        if (d.redirect || !d.page || !d.page.media) throw this.fail("watch", this.shape, undefined, "changed")
        $store.set(`miruro:slug:${id}`, s)
        const src = d.chunk(d.page.sourcesData)
        const eps = d.chunk(d.page.episodesData)
        const tracks = src && Array.isArray(src.tracks) ? src.tracks : undefined
        if (!eps || !Array.isArray(eps.episodes) || (!tracks && src !== null && eps.episodes.length > 0)) throw this.fail("watch", "Miruro did not send this episode's sources - retry in a minute (if it keeps happening, the extension needs an update)")
        if (src === null && eps.episodes.length > 0) throw this.fail("watch", "Miruro has not added sources yet, so this episode has no stream", "info", "not_ready")
        const kinds: Kinds = {}
        for (const t of (tracks || []) as any[]) {
            for (const p of (t && Array.isArray(t.providers) ? t.providers : []) as any[]) {
                const key = p && p.provider === "sun" ? t.track : p && p.provider === "bee" && t.track === "dub" ? "bee" : p && p.provider === "bee" && t.track === "ssub" ? "beessub" : ""
                if (!key) continue
                const mirrors: Mirror[] = []
                for (const sv of Array.isArray(p.servers) ? p.servers : []) {
                    const st = (sv && Array.isArray(sv.streams) ? sv.streams : []).filter((x: any) => x && x.format === "hls" && /^https:\/\//i.test(String(x.url)))[0]
                    if (st) mirrors.push({ url: st.url, headers: sv.headers && typeof sv.headers === "object" ? sv.headers : {} })
                }
                if (mirrors.length > 0) kinds[key] = { mirrors, subs: Array.isArray(p.subtitles) ? p.subtitles : [] }
            }
        }
        const seen: { [n: number]: boolean } = {}
        const episodes: { number: number; title: string }[] = []
        for (const e of eps.episodes as any[]) {
            if (!e || !Number.isInteger(e.number) || e.number < 1 || seen[e.number]) continue
            seen[e.number] = true
            episodes.push({ number: e.number, title: typeof e.title === "string" ? e.title : "" })
        }
        episodes.sort((a, b) => a.number - b.number)
        const counts = d.page.media.episodeCounts || {}
        const listing = { slug: s, dub: typeof counts.dub === "number" ? Math.max(counts.dub, 0) : -1, episodes }
        this.writeCache(`miruro:eps:${id}`, listing)
        this.writeCache(`miruro:src:${id}:${ep}`, kinds)
        return { listing, kinds }
    }

    private async data(scope: string, path: string): Promise<Data> {
        let res: FetchResponse
        try {
            res = await fetch(this.base + path)
        } catch (e) {
            throw this.fail(scope, `Miruro ${this.net(e)}`)
        }
        if (!res.ok) throw this.fail(scope, res.status === 403 || res.status === 429 || res.status === 503 ? `Miruro refused the request (HTTP ${res.status}) - retry in a minute` : `Miruro answered HTTP ${res.status}`, undefined, this.httpCode(res.status))
        let d: Data
        try {
            d = this.parse(res.text())
        } catch (_e) {
            throw this.fail(scope, this.shape, undefined, "changed")
        }
        if (d.failed) throw this.fail(scope, `Miruro's page failed (${d.failed}) - retry in a minute`, undefined, this.httpCode(d.failed))
        return d
    }

    private parse(body: string): Data {
        const chunks: { [id: string]: any[] } = {}
        let nodes: any[] = []
        let redirect = ""
        for (const line of body.split("\n")) {
            if (!line.trim()) continue
            const j = JSON.parse(line)
            if (j.type === "redirect") redirect = String(j.location || "")
            else if (j.type === "data" && Array.isArray(j.nodes)) nodes = j.nodes
            else if (j.type === "chunk") chunks[j.id] = j.data
        }
        const last = nodes.filter((n) => n && n.type === "data").pop()
        const bad = nodes.filter((n) => n && n.type === "error")[0]
        return {
            redirect,
            gone: !!bad && bad.status === 404,
            failed: bad && bad.status !== 404 ? bad.status || 500 : 0,
            page: last ? this.unflatten(last.data) : undefined,
            chunk: (v: any) => (v && v.__chunk !== undefined ? (chunks[v.__chunk] ? this.unflatten(chunks[v.__chunk]) : undefined) : v),
        }
    }

    private unflatten(values: any[]): any {
        if (!Array.isArray(values)) return undefined
        const done: { [i: number]: any } = {}
        const hyd = (i: number): any => {
            if (typeof i !== "number" || i < 0) return undefined
            if (i in done) return done[i]
            const v = values[i]
            if (!v || typeof v !== "object") return (done[i] = v)
            if (Array.isArray(v)) {
                if (typeof v[0] === "string") {
                    if (v[0] === "Promise") return (done[i] = { __chunk: hyd(v[1]) })
                    if (v[0] === "Date") return (done[i] = v[1])
                    if (v[0] !== "null") return (done[i] = undefined)
                    const o: any = (done[i] = {})
                    for (let k = 1; k < v.length; k += 2) o[v[k]] = hyd(v[k + 1])
                    return o
                }
                const a: any[] = (done[i] = [])
                for (const n of v) a.push(hyd(n))
                return a
            }
            const o: any = (done[i] = {})
            for (const k in v) o[k] = hyd(v[k])
            return o
        }
        return hyd(0)
    }

    private async playable(m: Mirror): Promise<string> {
        const master = await this.get(m.url, m.headers)
        if (master.indexOf("#EXTM3U") === -1) return ""
        const v = /#EXT-X-STREAM-INF[^\n]*\n\s*([^#\s]\S*)/.exec(master)
        const media = v ? await this.get(this.resolve(v[1], m.url), m.headers) : master
        return media.indexOf("#EXTINF") !== -1 ? master : ""
    }

    private async get(url: string, headers: { [key: string]: string }): Promise<string> {
        try {
            const res = await fetch(url, { headers })
            if (res.ok) return res.text()
            this.reportError("server", `${this.host(url)} answered HTTP ${res.status}`, "warn")
        } catch (e) {
            this.reportError("server", `${this.host(url)} ${this.net(e)}`, "warn")
        }
        return ""
    }

    private resolve(u: string, base: string): string {
        if (/^https?:\/\//i.test(u)) return u
        if (u.indexOf("//") === 0) return `https:${u}`
        if (u.charAt(0) === "/") return (base.match(/^https?:\/\/[^/]+/i) || [""])[0] + u
        return base.replace(/[?#].*$/, "").replace(/[^/]*$/, "") + u
    }

    private host(u: string): string {
        return (u.match(/^https?:\/\/([^/?#]+)/i) || ["", ""])[1].toLowerCase()
    }

    private subtitles(subs: Sub[], dub: boolean): VideoSubtitle[] {
        const seen: { [url: string]: boolean } = {}
        const list = subs.filter((s) => {
            if (!s || typeof s.file !== "string" || !/^https?:\/\//i.test(s.file) || seen[s.file]) return false
            return (seen[s.file] = true)
        })
        const english = (s: Sub) => /^en\b/i.test(s.language || "") || /^english\b/i.test(s.label || "")
        const signs = /\b(forced|signs?|songs?)\b/i
        const rank = (s: Sub) => (english(s) ? (signs.test(s.label || "") === dub ? (/\b(sdh|cc)\b/i.test(s.label || "") ? 6 : 8) : 4) : 0) + (s.default ? 1 : 0)
        let pick = 0
        for (let i = 1; i < list.length; i++) if (rank(list[i]) > rank(list[pick])) pick = i
        return [list[pick]]
            .concat(list.filter((_s, i) => i !== pick))
            .filter((s) => !!s)
            .slice(0, 50)
            .map((s, i) => ({
                id: String(i),
                url: s.file as string,
                language: (s.label || s.language || "Unknown").trim().replace(/,[^,()]*\s-\s[^,()]*/, ""),
                isDefault: i === 0,
            }))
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
            const line = "SEHERRv1 " + JSON.stringify({ t: Date.now(), ext: "aq-miruro", scope: scope, msg: this.plain(message), lvl: lvl, code, retryAfter })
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
