# 🎮 KAIRO - Turn Life Into a Game

A complete habit-tracking, quest-based RPG-style life management app built with Electron (Desktop) and vanilla JS. Works on **Windows, Mac, Linux, and Web**.

## ✨ Features

- **Character System**: Choose a class (Builder, Creator, Athlete, Scholar, Entrepreneur, Wildcard)
- **Habit Tracking**: Daily habits with 7-day view, streak counters
- **Quest Board**: Main/Side/Epic/Boss quests with subtasks
- **Level System**: Gain XP, level up, unlock achievements
- **Stats System**: HP, Focus, Energy, Social, Finance (affected by habits)
- **Shop**: Buy themes, XP potions, customizations with in-game gold
- **Auto-Save**: Data persists to localStorage (Web) or app data directory (Desktop)
- **Export/Import**: Full data backup system
- **Multi-Platform**: Native desktop app + web browser support

## 🚀 Quick Start

### Web Version (Easiest)
1. Open `public/index.html` in your browser
2. Start playing! Data auto-saves locally

### Desktop App (Windows/Mac/Linux)

#### Prerequisites
- Node.js 14+ (download from https://nodejs.org)
- npm (comes with Node.js)

#### Setup

```bash
# 1. Navigate to kairo-app directory
cd kairo-app

# 2. Install dependencies
npm install

# 3. Run in development
npm run dev

# OR build for production
npm run build:win    # Windows
npm run build:mac    # macOS
npm run build:linux  # Linux
npm run build:all    # All platforms
```

The built installers will be in the `dist` folder.

## 📁 File Structure

```
kairo-app/
├── main.js              # Electron main process
├── preload.js           # Electron security bridge
├── package.json         # Project config & dependencies
├── public/
│   ├── index.html       # UI template
│   ├── app.js           # Game logic & rendering
│   ├── icon.png         # App icon (add your own)
│   └── favicon.ico      # Favicon
└── dist/                # Built apps (after npm run build)
```

## 🎯 How to Play

1. **Create Character**: Choose name and class on startup
2. **Add Habits**: Go to Skills → Add habit (e.g., "Exercise", "Read")
3. **Complete Daily**: Check off habits each day to earn XP
4. **Create Quests**: Main quests for big goals, Side/Epic/Boss for challenges
5. **Level Up**: Earn XP from habits and quests, reach level 20 to become "Sovereign"
6. **Shop**: Use gold earned from habits to buy themes and potions

## 💾 Data Management

- **Auto-Save**: Every minute (Web) or on changes (Desktop)
- **Export**: Settings → Export Data (downloads JSON)
- **Import**: Settings → Import Data (restore from JSON)
- **Reset**: Settings → Reset All Data (⚠ irreversible)

## 🛠️ Customization

Edit these files to customize:

- **Colors**: In `public/app.js`, search for `--blue`, `--purple`, etc.
- **Habits/Quests**: Modify `defaultState()` function
- **Achievements**: Add new conditions in `checkAchievements()`
- **Shop Items**: Edit `THEMES` and `POTIONS` objects

## 📦 Building for Distribution

```bash
# Windows (NSIS installer + portable)
npm run build:win

# macOS (DMG)
npm run build:mac

# Linux (AppImage + DEB)
npm run build:linux

# All platforms
npm run build:all
```

Built apps will be in `dist/` folder ready to distribute.

## 🔐 Data Storage

- **Web**: `localStorage['kairo_v1']` (browser-local)
- **Electron**: `%APPDATA%/Kairo/kairo-data/` (Windows) or `~/Library/Application Support/Kairo/` (Mac)

## ⚙️ System Requirements

- **Windows**: Windows 7+
- **macOS**: macOS 10.12+
- **Linux**: Ubuntu 16.04+ (or equivalent)
- **Web**: Any modern browser (Chrome, Firefox, Safari, Edge)

## 🎨 Themes

Pre-built themes available in Shop:
- **Cyber Blue** (free, default)
- **Matrix Green** (300 gold)
- **Sunset Pink** (300 gold)
- **Midnight Purple** (400 gold)
- **Crimson Red** (500 gold)
- **Luxe Gold** (800 gold)

## 🐛 Troubleshooting

**App won't start:**
```bash
# Clear node_modules and reinstall
rm -r node_modules
npm install
npm run dev
```

**Can't build for Windows:**
- Make sure you're on Windows or have Wine installed
- Try: `npm install -g windows-build-tools`

**Data not saving:**
- Web: Check if localStorage is enabled in browser
- Desktop: Check folder permissions in app data directory

## 📝 License

MIT - Feel free to fork, modify, distribute!

## 🎮 Have Fun!

Remember: This is YOUR life OS. Customize it, make it yours, and actually level up in real life! 🚀

---

**Version**: 1.0.0  
**Last Updated**: 2024
