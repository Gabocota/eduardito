# eduardito

This is a standalone discord bot that will play music for you. 

Works on any number of servers at once, each with its own queue.

This is meant as a solution for small servers that don't want the hassle of looking for a decent music bot.

-------------------
Setup:
-------------------

Needs Node 22+, ffmpeg, python 3.11+ (for yt-dlp) and deno (yt-dlp uses it for YouTube). `yt-dlp` updates itself on startup.

`creds.json`: `{"bot_token": "...", "admin_id": "<your discord user id>"}`

`npm install && ./run.sh`

-------------------
Commands:
-------------------

!play <link/search> (!p) play now

!add <link/search> (!a) add to the queue

!skip (!s), !stop, !queue (!q), !clear, !shuffle

!repeat (!r) toggle repeating the current song

!lyrics [song] (!l) lyrics for the current song or a search

Links: YouTube (videos & playlists), Spotify (tracks, albums & playlists) and anything yt-dlp supports.

![image](https://github.com/Gabocota/eduardito/assets/88735758/1b55c3f6-75bb-42aa-bb4b-9bb849120402)
![image](https://github.com/Gabocota/eduardito/assets/88735758/b32c9655-06b1-4fb6-81d1-4690edf49ea4)
![image](https://github.com/Gabocota/eduardito/assets/88735758/30305ee9-4ace-46f2-b112-ad7bbf9d3748)

(Educational purposes)
