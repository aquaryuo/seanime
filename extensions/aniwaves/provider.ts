declare const console: { log(...args: any[]): void; info(...args: any[]): void; warn(...args: any[]): void; error(...args: any[]): void }

type Card = { id: string; slug: string; jp: string; en: string; type: string; start: FuzzyDate | null }
type Link = { group: string; sv: string; name: string; lid: string }
type Track = { file?: string; label?: string; kind?: string; default?: boolean }
type Payload = { sources?: string | { [quality: string]: string[] }; tracks?: Track[] }

class Provider implements AnimeProvider {
    private base = this.cfg("baseUrl", "https://aniwaves.tv").replace(/\/+$/, "")
    private extra = this.cfg("extraStreams", "off") === "on"
    private svIds: { [name: string]: string } = { Vidplay: "4", DatSaV: "14", MyCloud: "12" }
    private hlsHosts = ["ru-cdn1.dragonbyte.cc", "ru-ri-cdn3.dragonbyte.cc"]
    private mp4Labels: { [key: string]: string } = { HD: "720p", SD: "480p", HQ: "360p" }
    private busy = "aniwaves: too many requests right now - wait a minute and retry"
    private entities: { [name: string]: string } = { quot: '"', apos: "'", lt: "<", gt: ">", amp: "&", nbsp: " ", ndash: "\u2013", mdash: "\u2014", lsquo: "\u2018", rsquo: "\u2019", ldquo: "\u201c", rdquo: "\u201d", hellip: "\u2026", deg: "\u00b0", times: "\u00d7" }
    private marks: { [name: string]: string } = { grave: "\u0300", acute: "\u0301", circ: "\u0302", tilde: "\u0303", uml: "\u0308", ring: "\u030a", cedil: "\u0327" }
    private deadline = 0
    private unreadable = false
    private oddStatus = 0

    getSettings(): Settings {
        return { episodeServers: this.extra ? ["Vidplay", "DatSaV", "MyCloud"] : ["Vidplay", "DatSaV"], supportsDub: true }
    }

    async search(opts: SearchOptions): Promise<SearchResult[]> {
        const media = opts.media || ({ id: 0, synonyms: [], isAdult: false } as Media)
        const audio: SubOrDub = opts.dub ? "dub" : "sub"
        if (!media.romajiTitle && !media.englishTitle) {
            const cards = await this.searchCards(this.fold(opts.query || ""))
            if (!cards) throw this.fail("search", this.searchFailed())
            return cards.map((c) => this.result(c, c.en || c.jp, audio))
        }
        const ck = `aniwaves:pick:${media.id}:${audio}`
        const hit = this.readCache<SearchResult[]>(ck, 600000)
        if (hit) return hit
        const cards: Card[] = []
        let answered = false
        for (const q of this.queries(media)) {
            const got = await this.searchCards(q)
            if (!got) continue
            answered = true
            for (const c of got) if (!cards.some((x) => x.id === c.id)) cards.push(c)
            const p = this.pick(cards, media)
            if (p && p.dated) break
        }
        if (!answered) throw this.fail("search", this.searchFailed())
        const p = this.pick(cards, media)
        if (!p) return []
        const out = [this.result(p.card, this.shownTitle(p.card, media), audio)]
        this.writeCache(ck, out)
        return out
    }

    async findEpisodes(id: string): Promise<EpisodeDetails[]> {
        const [aid, a] = id.split("$")
        const audio = a === "dub" ? "dub" : "sub"
        if (!/^\d+$/.test(aid || "")) throw this.fail("episodes", `aniwaves: "${id}" is not an aniwaves id`)
        const res = await this.get("episodes", `${this.base}/ajax/episode/list/${aid}`)
        if (!res) throw this.fail("episodes", "aniwaves: the episode list could not be reached")
        const data = this.json<{ result?: string }>(res)
        if (!data || typeof data.result !== "string") throw this.fail("episodes", `aniwaves: the episode list answered in an unknown shape (HTTP ${res.status})`)
        const out: EpisodeDetails[] = []
        const seen: { [n: number]: boolean } = {}
        let listed = 0
        const re = /<li\b([^>]*)>\s*<a\b([^>]*)>/g
        let m: RegExpExecArray | null
        while ((m = re.exec(data.result)) !== null) {
            const ids = this.attr(m[2], "data-ids")
            const num = this.attr(m[2], "data-num")
            if (!ids || !/^\d+$/.test(num)) continue
            listed++
            const n = parseInt(num, 10)
            if (n < 1 || seen[n] || this.attr(m[2], `data-${audio}`) === "0") continue
            seen[n] = true
            const title = this.attr(m[1], "title").replace(/^Release:.*?\s-\s/, "").replace(/\uFFFD/g, "").trim()
            out.push({ id: `${ids}$${audio}`, number: n, url: `${this.base}${this.attr(m[2], "href") || `/watch/${aid}/ep-${n}`}`, title: title && !/^episode\s*[\d.]+$/i.test(title) ? title : undefined })
        }
        if (out.length === 0) throw this.fail("episodes", listed > 0 ? `aniwaves: no ${audio} episodes are out for this title yet` : "aniwaves: this title lists no episodes", listed > 0 ? "info" : undefined)
        return out.sort((x, y) => x.number - y.number)
    }

    async findEpisodeServer(episode: EpisodeDetails, server: string): Promise<EpisodeServer> {
        this.deadline = Date.now() + 10000
        const cut = episode.id.lastIndexOf("$")
        const ids = cut > 0 ? episode.id.slice(0, cut) : episode.id
        const audio = episode.id.slice(cut + 1) === "dub" ? "dub" : "sub"
        const sv = this.svIds[server]
        if (!sv || (server === "MyCloud" && !this.extra)) throw this.fail("server", `${server} is not a server this extension plays`)
        const links = await this.links(ids)
        let link: Link | undefined
        for (const g of audio === "dub" ? ["dub"] : ["sub", "ssub"]) link = link || links.find((l) => l.group === g && (l.sv === sv || l.name.toLowerCase() === server.toLowerCase()))
        if (!link) throw this.fail("server", `${server} is not offered for this episode`, "info")
        const got = await this.payload(server, link.lid)
        const headers = { Referer: `${got.origin}/` }
        const subtitles = this.subtitles(got.data.tracks)
        const src = got.data.sources
        if (typeof src === "string" && /^https?:\/\//i.test(src)) {
            const hls = await this.playableHls(server, src, headers)
            return { server, headers: hls.direct ? {} : headers, videoSources: [{ url: hls.url, type: "m3u8", quality: "auto", subtitles }] }
        }
        const videoSources = this.mp4Sources(src, subtitles)
        if (videoSources.length === 0) throw this.fail("server", `${server} answered without a stream link`)
        if (!(await this.mp4Plays(videoSources[0].url, headers))) throw this.fail("server", `${server} did not serve a playable stream`)
        return { server, headers, videoSources }
    }

    private cfg(name: string, fallback: string): string {
        try {
            const v = $getUserPreference(name)
            if (typeof v === "string" && v && v.indexOf("{{") === -1) return v
        } catch (_e) {}
        return fallback
    }

    private queries(media: Media): string[] {
        const out: string[] = []
        const add = (s?: string): void => {
            const q = this.fold(s || "").replace(/\s+/g, " ").trim()
            if (q && !out.some((o) => o.toLowerCase() === q.toLowerCase())) out.push(q)
        }
        add(media.romajiTitle)
        add(media.englishTitle)
        add((media.romajiTitle || "").split(":")[0])
        add((media.englishTitle || "").split(":")[0])
        for (const s of media.synonyms || []) add(s)
        return out.slice(0, 5)
    }

    private async searchCards(q: string): Promise<Card[] | undefined> {
        const ck = `aniwaves:q:${q.toLowerCase()}`
        const hit = this.readCache<Card[]>(ck, 300000)
        if (hit) return hit
        const res = await this.get("search", `${this.base}/ajax/anime/search?keyword=${encodeURIComponent(q)}`)
        if (!res) return undefined
        const data = this.json<{ html?: string; result?: { html?: string } }>(res)
        const html = data && data.result && typeof data.result.html === "string" ? data.result.html : data && typeof data.html === "string" ? data.html : undefined
        if (html === undefined) {
            this.oddStatus = res.status
            this.reportError("search", `the search answer was not recognized (HTTP ${res.status})`)
            return undefined
        }
        const cards = this.parseCards(html)
        this.writeCache(ck, cards)
        return cards
    }

    private parseCards(html: string): Card[] {
        const out: Card[] = []
        const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/g
        let m: RegExpExecArray | null
        while ((m = re.exec(html)) !== null) {
            const slug = this.attr(m[1], "href").replace(/^.*\/watch\//, "").replace(/[/?#].*$/, "")
            const id = (slug.match(/(\d+)$/) || [])[1]
            const name = /<div\b([^>]*\bd-title\b[^>]*)>([^<]*)</.exec(m[2])
            if (!id || !name) continue
            const dots: string[] = []
            const dr = /<span class="dot">([^<]*)<\/span>/g
            let d: RegExpExecArray | null
            while ((d = dr.exec(m[2])) !== null) dots.push(this.decode(d[1]).trim())
            const aired = dots.filter((x) => /\d{4}/.test(x))[0] || ""
            out.push({ id, slug, jp: this.attr(name[1], "data-jp"), en: this.decode(name[2]).trim(), type: dots.filter((x) => x && !/\d{4}|^\?$/.test(x))[0] || "", start: this.parseDate(aired) })
        }
        return out
    }

    private parseDate(s: string): FuzzyDate | null {
        const m = /([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),\s*(\d{4})/.exec(s)
        const month = m ? "janfebmaraprmayjunjulaugsepoctnovdec".indexOf(m[1].toLowerCase()) / 3 + 1 : 0
        if (m && month >= 1) return { year: parseInt(m[3], 10), month, day: parseInt(m[2], 10) }
        const y = /\b(\d{4})\b/.exec(s)
        return y ? { year: parseInt(y[1], 10) } : null
    }

    private pick(cards: Card[], media: Media): { card: Card; dated: boolean } | null {
        const targets = [media.romajiTitle, media.englishTitle].concat(media.synonyms || []).map((t) => this.normTitle(t || "")).filter((t) => t.length > 0)
        const want = media.startDate
        const fmt = (media.format || "").toUpperCase().replace("TV_SHORT", "TV")
        let best: { card: Card; dated: boolean; s: number } | null = null
        for (const c of cards) {
            const t = this.titleScore(c, targets)
            const type = c.type.toUpperCase().replace("TV SPECIAL", "SPECIAL")
            const dated = t >= 0.3 && (!fmt || !type || fmt === type || t >= 0.8) && this.sameStart(c.start, want)
            const gap = c.start && want && want.year ? Math.abs(c.start.year - want.year) : 0
            const conflict = (fmt === "MOVIE" && type === "TV") || (fmt === "TV" && type === "MOVIE")
            if (!dated && (t < 0.8 || gap > 1 || conflict || !this.sameNumbers(c, media))) continue
            const s = t + (dated ? 1 : 0) + (fmt && fmt === type ? 0.05 : 0) - gap * 0.01
            if (!best || s > best.s) best = { card: c, dated, s }
        }
        return best
    }

    private titleScore(c: Card, targets: string[]): number {
        let best = 0
        for (const n of [c.jp, c.en].map((x) => this.normTitle(x))) for (const t of targets) if (n) best = Math.max(best, this.simNorm(n, t))
        return best
    }

    private sameNumbers(c: Card, media: Media): boolean {
        const nums = (x?: string): string => (x || "").replace(/[^0-9]+/g, " ").trim()
        return nums(c.jp) === nums(media.romajiTitle) || (!!media.englishTitle && nums(c.en) === nums(media.englishTitle))
    }

    private sameStart(a: FuzzyDate | null, b: FuzzyDate | undefined): boolean {
        if (!a || !b || !b.year || !b.month || a.year !== b.year) return false
        if (!b.day || !a.day) return a.month === b.month
        return Math.abs(Date.UTC(a.year, (a.month || 1) - 1, a.day) - Date.UTC(b.year, b.month - 1, b.day)) <= 2 * 86400000
    }

    private shownTitle(c: Card, media: Media): string {
        const targets = [media.romajiTitle, media.englishTitle].concat(media.synonyms || []).map((t) => this.normTitle(t || "")).filter((t) => t.length > 0)
        const en = this.titleScore({ ...c, jp: "" }, targets)
        const jp = this.titleScore({ ...c, en: "" }, targets)
        return (jp > en ? c.jp : c.en) || c.en || c.jp
    }

    private result(c: Card, title: string, audio: SubOrDub): SearchResult {
        return { id: `${c.id}$${audio}`, title, url: `${this.base}/watch/${c.slug}`, subOrDub: audio }
    }

    private async links(ids: string): Promise<Link[]> {
        if (!/^[\w.=&-]{1,80}$/.test(ids)) throw this.fail("server", `aniwaves: "${ids}" is not an aniwaves episode id`)
        const ck = `aniwaves:sl:${ids}`
        const hit = this.readCache<Link[]>(ck, 600000)
        if (hit) return hit
        const res = await this.get("server", `${this.base}/ajax/server/list?servers=${ids}`)
        if (!res) throw this.fail("server", "aniwaves: the server list could not be reached")
        const data = this.json<{ result?: string }>(res)
        if (!data || typeof data.result !== "string") throw this.fail("server", `aniwaves: the server list answered in an unknown shape (HTTP ${res.status})`)
        const out: Link[] = []
        const re = /data-type="([\w-]+)"|<li\b([^>]*)>([^<]*)</g
        let group = ""
        let m: RegExpExecArray | null
        while ((m = re.exec(data.result)) !== null) {
            if (m[1]) group = m[1]
            else if (this.attr(m[2], "data-link-id")) out.push({ group, sv: this.attr(m[2], "data-sv-id"), name: this.decode(m[3]).trim(), lid: this.attr(m[2], "data-link-id") })
        }
        if (out.length === 0) throw this.fail("server", "aniwaves: the site lists no servers for this episode")
        this.writeCache(ck, out)
        return out
    }

    private async payload(server: string, lid: string): Promise<{ origin: string; data: Payload }> {
        const res = await this.get("server", `${this.base}/ajax/sources?id=${encodeURIComponent(lid)}`)
        const data = res && this.json<{ result?: { url?: string } }>(res)
        const embed = data && data.result && typeof data.result.url === "string" ? data.result.url : ""
        const m = /^(https?:\/\/[^/?#]+)((?:\/[^/?#]+)*)\/([0-9A-Za-z]+)(?:[?#]|$)/.exec(embed)
        if (!m) throw this.fail("server", `${server}: the site did not hand out a player link${res ? ` (HTTP ${res.status})` : ""}`)
        const gs = await this.get("server", `${m[1]}${m[2]}/getSources?id=${m[3]}`, { Referer: embed, "X-Requested-With": "XMLHttpRequest" })
        const body = gs && gs.ok ? this.json<Payload>(gs) : undefined
        if (!body || typeof body !== "object") throw this.fail("server", `${server}: the ${this.hostOf(embed)} player did not answer with sources${gs ? ` (HTTP ${gs.status})` : ""}`)
        return { origin: m[1], data: body }
    }

    private async playableHls(server: string, served: string, headers: { [k: string]: string }): Promise<{ url: string; direct: boolean }> {
        const tok = /^https?:\/\/[^/?#]+(\/cdns\/[^?#]+)(\?[^#]*)?/.exec(served)
        const cands = server === "MyCloud" ? [] : (tok ? this.hlsHosts.map((h) => `https://${h}${tok[1]}${tok[2] || ""}`) : []).concat(served)
        this.unreadable = false
        for (let i = 0; i < cands.length; i++) {
            if (cands.indexOf(cands[i]) !== i) continue
            if (i > 0 && this.outOfTime()) break
            if (await this.hlsPlays(cands[i], headers, "proxy")) return { url: cands[i], direct: false }
        }
        if (!this.outOfTime() && (await this.hlsPlays(served, {}, "cors"))) return { url: served, direct: true }
        if (this.extra && (await this.hlsPlays(served, headers, "any"))) return { url: served, direct: false }
        throw this.fail("server", this.unreadable ? `${server} only has a copy of this episode that Seanime's player can't read` : `${server} did not serve a playable stream`)
    }

    private async hlsPlays(url: string, headers: { [k: string]: string }, mode: "proxy" | "cors" | "any"): Promise<boolean> {
        const master = await this.playlist(url, headers, mode)
        const variant = master ? this.firstVariant(master, url) : ""
        return !!master && (!variant || !!(await this.playlist(variant, headers, mode)))
    }

    private async playlist(url: string, headers: { [k: string]: string }, mode: "proxy" | "cors" | "any"): Promise<string> {
        try {
            const res = await fetch(url, { headers })
            const body = res.ok ? res.text() : ""
            if (body.indexOf("#EXTM3U") === -1) return ""
            if (mode === "cors") return Object.keys(res.headers || {}).some((k) => k.toLowerCase() === "access-control-allow-origin" && res.headers[k] === "*") ? body : ""
            if (mode === "proxy" && !/mpegurl/i.test(res.contentType || "") && !/\.m3u8$/i.test(url.replace(/[?#].*$/, ""))) {
                this.unreadable = true
                return ""
            }
            return body
        } catch (_e) {
            return ""
        }
    }

    private firstVariant(master: string, url: string): string {
        const lines = master.split(/\r?\n/)
        for (let i = 0; i < lines.length; i++) {
            if (lines[i].indexOf("#EXT-X-STREAM-INF") !== 0) continue
            const u = (lines[i + 1] || "").trim()
            if (!u || u.charAt(0) === "#") return ""
            if (/^https?:\/\//i.test(u)) return u
            if (u.charAt(0) === "/") return (url.match(/^https?:\/\/[^/?#]+/i) || [""])[0] + u
            return url.replace(/[?#].*$/, "").replace(/[^/]*$/, "") + u
        }
        return ""
    }

    private mp4Sources(src: Payload["sources"], subtitles: VideoSubtitle[]): VideoSource[] {
        const out: VideoSource[] = []
        if (!src || typeof src !== "object") return out
        const keys = ["HD", "SD", "HQ"].filter((k) => k in src).concat(Object.keys(src).filter((k) => ["HD", "SD", "HQ"].indexOf(k) === -1))
        for (const k of keys) {
            const url = (Array.isArray(src[k]) ? src[k] : []).filter((u) => typeof u === "string" && /^https?:\/\//i.test(u))[0]
            const quality = this.mp4Labels[k] || k
            if (url && !out.some((v) => v.quality === quality)) out.push({ url, type: "mp4", quality, subtitles })
        }
        return out
    }

    private async mp4Plays(url: string, headers: { [k: string]: string }): Promise<boolean> {
        try {
            const res = await fetch(url, { headers: { ...headers, Range: "bytes=0-63" } })
            return (res.status === 200 || res.status === 206) && res.text().slice(0, 32).indexOf("ftyp") !== -1
        } catch (_e) {
            return false
        }
    }

    private subtitles(tracks: Track[] | undefined): VideoSubtitle[] {
        const seen: { [u: string]: boolean } = {}
        const list = (Array.isArray(tracks) ? tracks : []).filter((t) => {
            const ok = t && typeof t.file === "string" && /^https?:\/\//i.test(t.file) && (!t.kind || t.kind === "captions" || t.kind === "subtitles") && !seen[t.file]
            if (ok) seen[t.file as string] = true
            return ok
        })
        let pick = list.findIndex((t) => t.default === true)
        if (pick < 0) pick = list.findIndex((t) => /^en/i.test(t.label || ""))
        if (pick < 0) pick = 0
        return list
            .slice(pick, pick + 1)
            .concat(list.filter((_t, i) => i !== pick))
            .slice(0, 50)
            .map((t, i) => ({ id: String(i), url: t.file as string, language: (t.label || "").trim() || "English", isDefault: i === 0 }))
    }

    private async get(scope: string, url: string, headers?: { [k: string]: string }): Promise<FetchResponse | undefined> {
        let res: FetchResponse
        try {
            res = await fetch(url, { headers: headers || { Referer: `${this.base}/`, "X-Requested-With": "XMLHttpRequest" } })
        } catch (e) {
            this.reportError(scope, `${this.hostOf(url)} could not be reached: ${e instanceof Error ? e.message : String(e)}`, "warn")
            return undefined
        }
        if (res.status === 429) throw this.fail(scope, this.busy)
        return res
    }

    private json<T>(res: FetchResponse): T | undefined {
        try {
            return res.json<T>()
        } catch (_e) {
            return undefined
        }
    }

    private attr(attrs: string, name: string): string {
        const m = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs || "")
        return m ? this.decode(m[1]) : ""
    }

    private decode(s: string): string {
        return (s || "").replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m: string, k: string) => {
            if (k.charAt(0) === "#") return String.fromCharCode(/^#x/i.test(k) ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10))
            const acc = /^([a-zA-Z])(grave|acute|circ|tilde|uml|ring|cedil)$/.exec(k)
            return acc ? (acc[1] + this.marks[acc[2]]).normalize("NFC") : this.entities[k] || m
        })
    }

    private fold(s: string): string {
        return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    }

    private searchFailed(): string {
        return this.oddStatus ? `aniwaves: the search answer was not recognized (HTTP ${this.oddStatus}) - the site may have changed` : "aniwaves: search failed - the site could not be reached"
    }

    private hostOf(u: string): string {
        return ((u || "").match(/^https?:\/\/([^/?#]+)/i) || ["", "the player"])[1]
    }

    private normTitle(s: string): string {
        return this.fold(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "")
    }

    private simNorm(a: string, b: string): number {
        const ml = Math.max(a.length, b.length)
        return ml === 0 ? 0 : 1 - this.lev(a, b) / ml
    }

    private lev(a: string, b: string): number {
        if (!a.length) return b.length
        if (!b.length) return a.length
        const d: number[] = []
        for (let j = 0; j <= b.length; j++) d[j] = j
        for (let i = 1; i <= a.length; i++) {
            let prev = d[0]
            d[0] = i
            for (let j = 1; j <= b.length; j++) {
                const tmp = d[j]
                d[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, d[j], d[j - 1])
                prev = tmp
            }
        }
        return d[b.length]
    }

    private outOfTime(): boolean {
        return this.deadline > 0 && Date.now() > this.deadline
    }

    private readCache<T>(key: string, ttl: number): T | undefined {
        const entry = $store.get<{ at: number; data: T }>(key)
        if (entry && Date.now() - entry.at < ttl) return entry.data
        if (entry != null) $store.remove(key)
        return undefined
    }

    private writeCache<T>(key: string, data: T): void {
        $store.set(key, { at: Date.now(), data })
    }

    private reportError(scope: string, message: string, lvl?: "warn" | "info"): void {
        const line = "SEHERRv1 " + JSON.stringify({ t: Date.now(), ext: "aq-aniwaves", scope, msg: this.plain(message), lvl })
        if (lvl) console.warn(line)
        else console.error(line)
    }

    private plain(message: string): string {
        return message
            .replace(/\u2026/g, "...")
            .replace(/[\u2014\u2013]/g, "-")
            .replace(/[\u2018\u2019]/g, "'")
            .replace(/[\u201c\u201d]/g, '"')
            .replace(/\s+/g, " ")
            .replace(/[^\x20-\x7e]/g, "?")
            .trim()
    }

    private fail(scope: string, message: string, lvl?: "warn" | "info"): string {
        this.reportError(scope, message, lvl)
        return message
    }
}
