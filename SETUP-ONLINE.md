# Turning on online play (Firebase, free)

Online play on the GitHub Pages site uses Firebase, a free Google service, to pass moves between players. You set this up once, in about 10 minutes. Everything here is on Firebase's free "Spark" plan, and no credit card is needed.

## 1. Create a Firebase project
1. Go to https://console.firebase.google.com and sign in with a Google account.
2. Click **Create a project** (or **Add project**). Name it something like `gambit-chess`.
3. Google Analytics is optional. You can turn it off. Click **Create project**, then **Continue**.

## 2. Turn on guest sign-in
Players don't make accounts. Each browser gets an anonymous guest identity, which keeps their name and rating.
1. In the left menu, open **Build → Authentication** and click **Get started**.
2. On the **Sign-in method** tab, click **Anonymous**, switch it **on**, and click **Save**.
3. Open the **Settings** tab → **Authorized domains** → **Add domain**, and add:
   `velichkovadim14-rgb.github.io`

## 3. Create the database
1. In the left menu, open **Build → Realtime Database** and click **Create Database**.
2. Pick a location close to you and click **Next**.
3. Choose **Start in locked mode** and click **Enable**.
4. Open the **Rules** tab, delete what's there, paste in the entire contents of [`database.rules.json`](database.rules.json) from this repo, and click **Publish**.

## 4. Get your config
1. Click the **gear icon** next to *Project Overview* → **Project settings**.
2. Under **Your apps**, click the **Web** icon (`</>`).
3. Give it a nickname (e.g. `gambit`). Leave *Firebase Hosting* unticked, then click **Register app**.
4. Firebase shows a code block containing `const firebaseConfig = { ... }`. Copy the part between `{` and `}`.

## 5. Plug it in
Paste that config into [`public/firebase-config.js`](public/firebase-config.js) so it reads:

```js
window.GAMBIT_FIREBASE = {
  apiKey: "...",
  authDomain: "....firebaseapp.com",
  databaseURL: "https://....firebaseio.com",
  projectId: "...",
  storageBucket: "...",
  messagingSenderId: "...",
  appId: "..."
};
```

Then update the GitHub Pages site (see the README). If Claude is helping you, you can paste the config in the chat instead and it does this step for you.

These values are **not secret**. Every Firebase website sends them to visitors. The database rules from step 3 are what keep the data safe.

Make sure the config includes `databaseURL`. If it's missing, copy it from the Realtime Database page; it's the URL shown at the top of the **Data** tab.

## Good to know
- **Free limits:** the free plan allows about 100 people connected at once and plenty of traffic for a hobby site.
- **Cheating:** moves are checked by both players' browsers, not by a server, so a determined cheater could tamper with their own client. That's fine for playing friends, but it isn't tournament-grade.
- **Single-file version:** `gambit.html` includes online play too, but Firebase sign-in usually doesn't work from a file opened straight off your disk. Play online on the website.
