# Intensor

A local-first AI coding tool with a web app and a CLI. It runs on your computer and you bring your own API keys.

**Early version:** tested on very little hardware. It can make mistakes, so review its changes and keep backups.

## What you need

- [Node.js 22](https://nodejs.org)
- An API key from a supported provider (for example NVIDIA, Google Gemini or Hugging Face)

## Web app

1. Download: click **Code → Download ZIP** at the top of this page, then unzip it.
2. Open a terminal in the unzipped folder (usually `Intensor-cli-main`).
   - Mac: open Terminal, type `cd ` (with a space), drag the folder into the window and press Enter.
   - Windows: right-click inside the folder and choose **Open in Terminal**.
3. Install (first time only):

   ```bash
   npm install
   npm run build
   ```

4. Start:

   ```bash
   npm start
   ```

5. Open http://localhost:3000, create your account, then add your API key in **Vault**.

To stop it, press **Ctrl + C** in the terminal. To use it again, repeat steps 2 and 4.

## CLI

Needs [Git](https://git-scm.com).

```bash
git clone https://github.com/nickdeshpande/Intensor-cli.git
cd Intensor-cli
npm install
npm link
```

Then open any project folder, run `intensor`, and add a key:

```
/keys set nvidia YOUR_KEY
```

## Update

If you used Git:

```bash
git pull
npm install
npm run build
```

If you used the ZIP: download and install the new one, then copy your `data` folder from the old folder into the new one.

## Notes

- Your accounts, chats and saved keys are in the `data` folder. Don't share or upload it.
- Your prompts and code are sent to the model provider you choose. Check its terms. NVIDIA's free endpoints are for trial use, so don't send private data.
- The install has been tested on macOS 11. Windows and Linux are not yet tested.

## License

MIT
