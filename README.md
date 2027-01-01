# Intensor

A local-first AI coding tool with a web app and a CLI. You bring your own API keys.

**Early version:** tested on very little hardware. It can make mistakes, so review its changes and keep backups.

## Requirements

- Node.js 22
- Git
- An API key from a supported provider (for example NVIDIA, Google Gemini or Hugging Face)

## Install

```bash
git clone https://github.com/nickdeshpande/Intensor-cli.git
cd Intensor-cli
npm install
```

## CLI

```bash
npm link
```

Then open any project folder and run `intensor`. Add a key inside it:

```
/keys set nvidia YOUR_KEY
```

## Web app

```bash
npm run build
npm start
```

Open http://localhost:3000 in your browser.

## Update

```bash
git pull
npm install
npm run build
```

## Notes

- Keep your keys out of Git. Never commit `.env` or the `data` folder.
- Your prompts and code are sent to the model provider you choose. Check its terms. NVIDIA's free endpoints are for trial use, so don't send private data.
- Older systems, including older macOS versions, may fail during `npm install`.

## License

MIT
