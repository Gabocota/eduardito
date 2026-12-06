const fs = require('fs')
const path = require('path')
const { execFile } = require('child_process')
const { randomUUID } = require('crypto')
const { Client, Events, GatewayIntentBits } = require('discord.js')
const {
    joinVoiceChannel,
    getVoiceConnection,
    createAudioPlayer,
    createAudioResource,
    entersState,
    AudioPlayerStatus,
    VoiceConnectionStatus,
} = require('@discordjs/voice')

const config = JSON.parse(fs.readFileSync(path.join(__dirname, 'creds.json'), 'utf-8'))
const FILES = path.join(__dirname, 'files')
const PYTHON = 'python3.11' // yt-dlp needs >= 3.11, system python3 is 3.10
const YTDLP = path.join(__dirname, 'yt-dlp')
const DENO = '/home/gabocota/deno'

fs.rmSync(FILES, { recursive: true, force: true }) // leftovers from a previous run
fs.mkdirSync(FILES)

// --- yt-dlp ---

function ytdlp(args) {
    return new Promise((resolve, reject) => {
        execFile(PYTHON, [YTDLP, '--js-runtimes', `deno:${DENO}`, ...args], { timeout: 5 * 60e3, maxBuffer: 16e6 }, (err, stdout, stderr) => {
            if (err) reject(new Error(stderr.trim().split('\n').pop() || err.message))
            else resolve(stdout.trim().split('\n').filter(Boolean))
        })
    })
}

// url (or "ytsearch1:...") -> [{url, name, duration}], also expands youtube playlists
async function lookup(target) {
    const lines = await ytdlp(['--flat-playlist', '--no-playlist', '--print', '%(webpage_url,url)s\t%(title)s\t%(duration_string)s', target])
    return lines.map(l => {
        const [url, name, duration] = l.split('\t')
        return { url, name, duration }
    })
}

async function download(song) {
    for (let attempt = 1; ; attempt++) { // youtube downloads flake, retry before giving up
        try {
            const [file, url] = await ytdlp(['-f', 'bestaudio/best', '--no-playlist', '-o', path.join(FILES, randomUUID() + '.%(ext)s'),
                '--print', 'after_move:filepath', '--print', 'after_move:webpage_url', song.url])
            if (!file) throw new Error('nothing found')
            song.url = url // resolves "ytsearch1:" to the real link
            return file
        } catch (e) {
            if (attempt >= 3) throw e
            console.log(`Download failed (${attempt}), retrying: ${song.url}`)
            await new Promise(r => setTimeout(r, 2000))
        }
    }
}

function prefetch(song) {
    if (song && !song.file) {
        song.file = download(song)
        song.file.catch(() => {}) // surfaced when played, don't crash on unhandled rejection
    }
    return song?.file
}

function discard(song) {
    song?.file?.then(f => fs.rm(f, { force: true }, () => {}), () => {})
}

// --- spotify (public embed page carries the data as JSON) ---

async function spotify(type, id) {
    const html = await (await fetch(`https://open.spotify.com/embed/${type}/${id}`, { headers: { 'User-Agent': 'Mozilla/5.0' } })).text()
    const json = html.match(/<script id="__NEXT_DATA__" type="application\/json">(.*?)<\/script>/s)?.[1]
    const entity = json && JSON.parse(json).props.pageProps.state?.data?.entity
    if (!entity) throw new Error("couldn't read that from Spotify, make sure it's public")
    const tracks = type === 'track'
        ? [{ title: entity.name, subtitle: entity.artists.map(a => a.name).join(', ') }]
        : entity.trackList
    return tracks.map(t => ({ url: `ytsearch1:${t.title} ${t.subtitle}`, name: `${t.title} - ${t.subtitle}` }))
}

// --- request -> songs ---

async function resolve(query, message) {
    const sp = query.match(/open\.spotify\.com\/(?:intl-[\w-]+\/)?(?:embed\/)?(track|album|playlist)\/(\w+)/)
    if (sp) return spotify(sp[1], sp[2])
    if (/^https?:\/\//.test(query)) return lookup(query)

    const results = await lookup(`ytsearch5:${query}`)
    if (!results.length) throw new Error('no results')
    await message.reply('Choose one by sending the number (or `cancel`):\n' +
        results.map((r, i) => `${i + 1}- **${r.name}** (${r.duration})`).join('\n'))
    const answer = (await message.channel.awaitMessages({
        filter: m => m.author.id === message.author.id && /^(\d+|cancel)$/i.test(m.content.trim()),
        max: 1,
        time: 60e3,
    })).first()
    const pick = results[parseInt(answer?.content) - 1]
    if (!pick) {
        message.reply('cancelled')
        return []
    }
    return [pick]
}

// --- per-server player state ---

const guilds = new Map()

function state(guild) {
    let s = guilds.get(guild.id)
    if (!s) {
        s = { guild, queue: [], current: null, repeat: false, text: null, player: createAudioPlayer() }
        s.player.on(AudioPlayerStatus.Idle, () => advance(s))
        s.player.on('error', e => console.error('Player error:', e.message)) // Idle follows, moves on
        guilds.set(guild.id, s)
    }
    return s
}

function connect(s, channelId) {
    const existing = getVoiceConnection(s.guild.id)
    if (existing && existing.joinConfig.channelId === channelId) return
    const conn = joinVoiceChannel({ channelId, guildId: s.guild.id, adapterCreator: s.guild.voiceAdapterCreator })
    conn.subscribe(s.player)
    if (existing) return
    conn.on(VoiceConnectionStatus.Disconnected, async () => {
        try { // moved to another channel reconnects by itself, kicked doesn't
            await Promise.race([
                entersState(conn, VoiceConnectionStatus.Signalling, 5000),
                entersState(conn, VoiceConnectionStatus.Connecting, 5000),
            ])
        } catch {
            stop(s)
        }
    })
}

function leave(s) {
    const conn = getVoiceConnection(s.guild.id)
    if (conn && conn.state.status !== VoiceConnectionStatus.Destroyed) conn.destroy()
}

async function advance(s) {
    const prev = s.current
    const song = s.repeat && prev ? prev : s.queue.shift()
    if (prev && prev !== song) discard(prev)
    s.current = song || null
    if (!song) return leave(s)

    let file
    try {
        file = await prefetch(song)
    } catch (e) {
        if (s.current !== song) return
        s.text?.send(`Error downloading **${song.name}**\n${e.message}`)
        s.current = null
        discard(song)
        return advance(s)
    }
    if (s.current !== song) return // skipped or stopped while downloading

    connect(s, song.voiceChannelId)
    s.player.play(createAudioResource(file))
    if (song !== prev) {
        s.text?.send(`Now playing: **${song.name}**`)
        fs.appendFile(path.join(__dirname, 'songs.txt'), `${song.user}: ${song.url}\n`, () => {})
    }
    prefetch(s.queue[0])
}

function skip(s) {
    s.repeat = false
    if (!s.player.stop()) advance(s) // still downloading: Idle won't fire, move on by hand
}

function stop(s) {
    s.queue.forEach(discard)
    s.queue = []
    s.repeat = false
    discard(s.current)
    s.current = null
    s.player.stop()
    leave(s)
}

// --- commands ---

const HELP = `**Commands**
\`!play <link/search>\` (\`!p\`) play now
\`!add <link/search>\` (\`!a\`) add to the queue
\`!skip\` (\`!s\`), \`!stop\`, \`!queue\` (\`!q\`), \`!clear\`, \`!shuffle\`
\`!repeat\` (\`!r\`) toggle repeating the current song
\`!lyrics [song]\` (\`!l\`) lyrics for the current song or a search
Links: YouTube (videos & playlists), Spotify (tracks, albums & playlists) and anything yt-dlp supports.`

async function enqueue(message, query, now) {
    if (!query) return message.reply('Please provide a link or a search term')
    const voiceChannelId = message.member?.voice.channelId
    if (!voiceChannelId) return message.reply('Join a voice channel first')
    const s = state(message.guild)
    s.text = message.channel

    let songs
    try {
        songs = await resolve(query, message)
    } catch (e) {
        return message.reply(`That didn't work: ${e.message}`)
    }
    if (!songs.length) return
    songs = songs.map(x => ({ ...x, user: message.author.username, voiceChannelId }))

    if (now) s.queue.unshift(...songs)
    else s.queue.push(...songs)

    if (!s.current) advance(s)
    else if (now) skip(s)
    else {
        message.reply(songs.length === 1 ? `**${songs[0].name}** added to the queue` : `Added ${songs.length} songs to the queue`)
        if (s.queue[0] === songs[0]) prefetch(songs[0])
    }
}

async function lyrics(message, query) {
    query ||= guilds.get(message.guild.id)?.current?.name
    if (!query) return message.reply('Nothing is playing, tell me what song')
    const res = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(query)}`).then(r => r.json()).catch(() => [])
    const hit = res.find?.(r => r.plainLyrics)
    if (!hit) return message.reply(`No lyrics found for **${query}**`)
    const text = `**${hit.trackName} - ${hit.artistName}**\n${hit.plainLyrics}`
    for (let i = 0; i < text.length; i += 2000) await message.channel.send(text.slice(i, i + 2000))
}

const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent, GatewayIntentBits.GuildVoiceStates],
})

client.once(Events.ClientReady, c => console.log(`Logged in as ${c.user.tag}`))

client.on(Events.MessageCreate, async message => {
    if (message.author.bot || !message.guild) return
    const [cmd, ...rest] = message.content.trim().split(/\s+/)
    const arg = rest.join(' ')
    const s = guilds.get(message.guild.id)

    switch (cmd.toLowerCase()) {
        case '!play': case '!p':
            return enqueue(message, arg, true)
        case '!add': case '!a':
            return enqueue(message, arg, false)
        case '!playlist': case '!album': // old commands, !add handles these links now
            return enqueue(message, arg, false)
        case '!skip': case '!s':
            if (!s?.current) return message.reply("I'm not playing anything rn")
            return skip(s)
        case '!stop':
            if (!s?.current) return message.reply('I am not currently in a voice channel.')
            stop(s)
            return message.reply('stopped')
        case '!repeat': case '!r':
            if (!s?.current) return message.reply("I'm not playing anything rn")
            s.repeat = !s.repeat
            return message.reply(`repeat is now ${s.repeat ? 'on' : 'off'}`)
        case '!clear':
            s?.queue.forEach(discard)
            if (s) s.queue = []
            return message.reply('Queue cleared')
        case '!shuffle':
            if (!s?.queue.length) return message.reply('there is nothing on the queue')
            for (let i = s.queue.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [s.queue[i], s.queue[j]] = [s.queue[j], s.queue[i]]
            }
            prefetch(s.queue[0])
            return message.reply('Queue shuffled')
        case '!queue': case '!q': {
            if (!s?.current && !s?.queue.length) return message.reply('there is nothing on the queue')
            const lines = s.queue.slice(0, 20).map((x, i) => `${i + 1}- **${x.name}**`)
            if (s.queue.length > 20) lines.push(`...and ${s.queue.length - 20} more`)
            return message.reply(`Now playing: **${s.current?.name ?? 'nothing'}**${s.repeat ? ' (repeat)' : ''}\n${lines.join('\n')}`.slice(0, 2000))
        }
        case '!lyrics': case '!l':
            return lyrics(message, arg)
        case '!leave':
            if (message.author.id !== config.admin_id) return
            await message.reply('bye')
            return message.guild.leave()
        case '!help': case '!h':
            return message.reply(HELP)
    }
})

// youtube breaks old yt-dlp versions often; update before taking requests so no download races the swap
ytdlp(['-U']).then(out => console.log(out.pop()), e => console.log('yt-dlp update failed:', e.message))
    .finally(() => client.login(config.bot_token))
