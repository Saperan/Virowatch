# Virowatch

Virowatch is a lightweight browser front end for browsing and watching anime, movies, TV shows and live sports in one place.

## Features

- Unified search and home rows for anime, movies, TV shows and live events
- Viro account sign-in with profile picture, banner and bio
- Friends, user search and end-to-end encrypted direct messages on the Viro chat system
- Local watchlist plus optional AniList and KazoQueue sync
- Custom player UI, subtitles, watch party and history
- Desktop and TV layouts

## Run locally

Serve the repository root with any static HTTP server, for example:

```sh
python -m http.server 8899
```

Then open `http://localhost:8899/`.

Viro account and chat requests go to `https://virobox.cc/api` in production, or a local bridge during development.

## Notes

- No content is hosted in this repository; media comes from third-party sources.
- AniList and KazoQueue sync are optional and only run after you connect an account.
