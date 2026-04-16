# Front Inbox Manager — Setup

## One-time setup (2 minutes)

**1. Get your Front API token**
Front app → Settings → Developers → API Tokens → Create token

**2. Create your .env file**
```bash
cd front-inbox
cp .env.example .env
# Open .env and replace "your_front_api_token_here" with your actual token
```

**3. Install (already done if you cloned this repo)**
```bash
npm install
```

## Start the app

```bash
cd front-inbox
npm start
```

Then open: **http://localhost:3001**

## What you'll see

| Color | Category | Meaning |
|-------|----------|---------|
| Green | Legit | Personal emails directed at you — respond to these |
| Amber | Promo | Promotional / sales emails |
| Red   | Junk  | Newsletters, no-reply senders, automated mail |

## Workflow

1. **Filter to "Legit"** → respond to emails that need your attention
2. **Filter to "Junk" → Select All → Archive Selected** → wipe junk in one click
3. **Flag senders** as you encounter spam → they appear in the Spam Senders tab
4. **Spam Senders tab** → check boxes → "Archive + Unsubscribe Selected" → archives all emails from those senders

Flagged senders persist in your browser between sessions.
