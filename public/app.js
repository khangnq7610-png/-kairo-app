const LEGACY_KEY = 'kairo_v1';
const PENDING_KEY = 'kairo_pending_v2';
const ONBOARDING_DRAFT_KEY = 'kairo_onboarding_draft_v2';
const MIGRATION_SNAPSHOT_PREFIX = 'kairo_migration_snapshot_v1:';
const ACTIVE_ACCOUNT_KEY = 'kairo_active_account_v1';
let activeStorageKey = PENDING_KEY;
let currentAuthUser = null;
let authConfigured = false;
let handledAuthUserId = '';
let explicitSignOutInProgress = false;
let authTransitionGeneration = 0;
let activeAuthTransitionPromise = null;
let activeAuthTransitionUserId = '';
// True from the moment an account session exists until the migration choice is
// committed. During that window S still holds the guest profile while the main
// process already reports the account user, so outbound writes must be frozen.
let migrationInProgress = false;
let accountDeletionInProgress = false;

function userStorageKey(userId) {
  return `kairo_user_${String(userId || '').replace(/[^a-f0-9-]/gi, '')}`;
}

function setActiveStorageUser(userId) {
  activeStorageKey = userId ? userStorageKey(userId) : PENDING_KEY;
}

function cloneState(value) {
  return value ? JSON.parse(JSON.stringify(value)) : null;
}

function loadStateFromStorageKey(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const state = JSON.parse(raw);
    return state && typeof state === 'object' && !Array.isArray(state) ? state : null;
  } catch { return null; }
}
const SCHEMA_VERSION = 4;
const TUTORIAL_VERSION = 1;
const GAME_ONLY_PAGES = new Set(['achievements', 'shop']);

const TUTORS = Object.freeze({
  david: {
    id: 'david',
    name: 'David',
    asset: 'assets/kairo-tutor-david.png',
    role: 'Calm strategist',
    description: 'Direct, composed, and focused on the next useful move.',
  },
  eva: {
    id: 'eva',
    name: 'Eva',
    asset: 'assets/kairo-tutor-eva.png',
    role: 'Warm strategist',
    description: 'Clear, encouraging, and good at making complex things feel simple.',
  },
});

function makeTutorialState(tutorId = 'david', autoStart = false) {
  return {
    tutorId: TUTORS[tutorId] ? tutorId : 'david',
    completedVersion: 0,
    skippedVersion: 0,
    currentStep: 0,
    startedAt: '',
    completedAt: '',
    skippedAt: '',
    autoStart: !!autoStart,
  };
}

function selectedTutor() {
  return TUTORS[S?.tutorial?.tutorId] || TUTORS.david;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeText(value, maxLength = 200) {
  return String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, maxLength);
}

function safeId(value, prefix = 'id') {
  const clean = String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  return clean || `${prefix}_${nanoid()}`;
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function reduceMotion() {
  return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}

const PAGE_ORDER = ['home', 'quests', 'achievements', 'skills', 'coach', 'shop', 'archive', 'settings'];
let currentTab = 'home';
let isTransitioning = false;
let activePlanTab = 'week';
let navAudioContext = null;
const openPlanDays = new Set();
let plannerExpandedInitialized = false;

function playNavigationSfx(direction = 1) {
  if (!S || isFocusMode() || reduceMotion() || S.preferences?.sfxEnabled === false) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    navAudioContext = navAudioContext || new AudioCtx();
    const now = navAudioContext.currentTime;
    const oscillator = navAudioContext.createOscillator();
    const gain = navAudioContext.createGain();
    oscillator.type = 'sine';
    oscillator.frequency.setValueAtTime(direction > 0 ? 310 : 520, now);
    oscillator.frequency.exponentialRampToValueAtTime(direction > 0 ? 620 : 260, now + .13);
    gain.gain.setValueAtTime(.0001, now);
    gain.gain.exponentialRampToValueAtTime(.035, now + .018);
    gain.gain.exponentialRampToValueAtTime(.0001, now + .14);
    oscillator.connect(gain);
    gain.connect(navAudioContext.destination);
    oscillator.start(now);
    oscillator.stop(now + .15);
    oscillator.addEventListener('ended', () => { oscillator.disconnect(); gain.disconnect(); }, { once: true });
  } catch {}
}

function emitNavigationComplete(page) {
  window.dispatchEvent(new CustomEvent('kairo:navigation-complete', { detail: { page } }));
}

function navigateTo(newPage) {
  if (isTransitioning) return;
  if (!PAGE_ORDER.includes(newPage)) return;
  if (isFocusMode() && GAME_ONLY_PAGES.has(newPage)) newPage = 'home';
  if (currentTab === newPage) {
    setTab(newPage, document.querySelector(`.nav-btn[data-page="${newPage}"]`));
    emitNavigationComplete(newPage);
    return;
  }

  const oldIndex = PAGE_ORDER.indexOf(currentTab);
  const newIndex = PAGE_ORDER.indexOf(newPage);
  const goingRight = newIndex > oldIndex;
  const transitionOutMs = reduceMotion() ? 0 : (isFocusMode() ? 160 : 150);
  const transitionInMs = reduceMotion() ? 0 : (isFocusMode() ? 320 : 250);
  if (newPage === 'quests' && isFocusMode()) setPlanTab('goals');
  if (newPage !== 'home') resetAvatarMotion(true);
  playNavigationSfx(goingRight ? 1 : -1);

  if (reduceMotion()) {
    currentTab = newPage;
    setTab(newPage, document.querySelector('.nav-btn[data-page="' + newPage + '"]'));
    emitNavigationComplete(newPage);
    return;
  }

  isTransitioning = true;

  const oldEl = document.getElementById('page-' + currentTab);
  if (oldEl) {
    oldEl.classList.add(goingRight ? 'slide-out-left' : 'slide-out-right');
    setTimeout(() => oldEl.classList.remove('slide-out-left', 'slide-out-right'), transitionOutMs);
  }

  currentTab = newPage;

  setTimeout(() => {
    const navBtn = document.querySelector(`.nav-btn[data-page="${newPage}"]`);
    setTab(newPage, navBtn);

    const newEl = document.getElementById('page-' + newPage);
    if (newEl) {
      newEl.classList.add(goingRight ? 'slide-in-right' : 'slide-in-left');
      setTimeout(() => {
        newEl.classList.remove('slide-in-right', 'slide-in-left');
        isTransitioning = false;
        emitNavigationComplete(newPage);
      }, transitionInMs);
    } else {
      isTransitioning = false;
      emitNavigationComplete(newPage);
    }
  }, transitionOutMs);
}

function setPlanTab(tab) {
  activePlanTab = tab === 'goals' ? 'goals' : 'week';
  if (isFocusMode()) activePlanTab = 'goals';
  ['week', 'goals'].forEach(name => {
    const button = document.getElementById(`plan-tab-${name}`);
    const panel = document.getElementById(`plan-panel-${name}`);
    const active = name === activePlanTab;
    if (button) {
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', String(active));
      button.tabIndex = active ? 0 : -1;
    }
    if (panel) panel.classList.toggle('active', active);
  });
  const addGoal = document.getElementById('plan-add-goal');
  if (addGoal) addGoal.style.display = activePlanTab === 'goals' || isFocusMode() ? 'inline-flex' : 'none';
}

function handlePlanTabKey(event, current) {
  const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
  if (!keys.includes(event.key)) return;
  event.preventDefault();
  let next = current;
  if (event.key === 'ArrowLeft' || event.key === 'Home') next = 'week';
  if (event.key === 'ArrowRight' || event.key === 'End') next = 'goals';
  setPlanTab(next);
  document.getElementById(`plan-tab-${next}`)?.focus();
}

function openPlan(tab = 'week') {
  setPlanTab(tab);
  if (currentTab === 'quests') setTab('quests', document.querySelector('.nav-btn[data-page="quests"]'));
  else navigateTo('quests');
}

function addNavRipple(btn) {
  const ripple = document.createElement('span');
  ripple.className = 'nav-ripple';
  const rect = btn.getBoundingClientRect();
  const size = Math.max(rect.width, rect.height);
  ripple.style.width = ripple.style.height = size + 'px';
  ripple.style.left = (rect.width / 2 - size / 2) + 'px';
  ripple.style.top = (rect.height / 2 - size / 2) + 'px';
  btn.appendChild(ripple);
  setTimeout(() => ripple.remove(), 500);
}

// ─── COACHES DATA ─────────────────────────────────────────────────────────────
const COACHES = [
  {
    id: 'sensei',
    name: 'The Sensei',
    tier: 1,
    unlockLevel: 1,
    cost: 0,
    emoji: '🥋',
    style: 'Calm. Wise. Patient.',
    buff: { type: 'xp_all', amount: 5 },
    buffDesc: '+5% all XP',
    quotes: {
      morning: [
        "The day belongs to those who claimed it first.",
        "Rise. The work does not do itself.",
        "Every master was once a beginner. Begin."
      ],
      noon: [
        "Midday check. Are you ahead or behind?",
        "Half the day remains. Use it.",
        "The disciplined never wonder what time it is."
      ],
      evening: [
        "What did you build today?",
        "Rest is earned. Did you earn it?",
        "Tomorrow needs a better version of you. Prepare."
      ],
      streak: {
        3: "3 days. The habit is forming.",
        7: "7 days. You kept your word.",
        30: "30 days. You are no longer the same person.",
        100: "100 days. Legends are made of exactly this."
      }
    }
  },
  {
    id: 'shadow',
    name: 'The Shadow',
    tier: 1,
    unlockLevel: 5,
    cost: 0,
    emoji: '👁️',
    style: 'Mysterious. Intense. Relentless.',
    buff: { type: 'xp_quests', amount: 10 },
    buffDesc: '+10% goal XP',
    quotes: {
      morning: [
        "Everyone quits. That's why there's room at the top.",
        "While they sleep, you rise. That's the difference.",
        "Today is another chance to outwork who you were."
      ],
      noon: [
        "Half the day gone. What's your excuse?",
        "The shadow never rests. Neither should you.",
        "Check your progress. Adjust. Dominate."
      ],
      evening: [
        "The weak are celebrating. You're still working.",
        "Another day logged. The grind never lies.",
        "Sleep knowing you outworked yesterday's version."
      ],
      streak: {
        3: "3 days in. They said you wouldn't last.",
        7: "7 days. You proved something to yourself.",
        30: "30 days. The shadow respects consistency.",
        100: "100 days. You are the grind now."
      }
    }
  },
  {
    id: 'monk',
    name: 'The Monk',
    tier: 2,
    unlockLevel: 1,
    unlockCondition: 'streak_30',
    cost: 0,
    emoji: '🧘',
    style: 'Silent. Disciplined. Unbreakable.',
    buff: { type: 'xp_mind', amount: 15 },
    buffDesc: '+15% Mind XP',
    quotes: {
      morning: [
        "Silence your mind. Begin.",
        "Discipline is the highest form of self-love.",
        "The calm mind cuts deeper than the loud one."
      ],
      noon: [
        "The disciplined mind needs no motivation.",
        "Halfway. Breathe. Continue.",
        "Focus is a weapon. Use it."
      ],
      evening: [
        "Reflect. Improve. Sleep. Repeat.",
        "The monk does not celebrate. He prepares.",
        "Today's discipline is tomorrow's strength."
      ],
      streak: {
        3: "3 days of silence and action.",
        7: "7 days. The mind is sharpening.",
        30: "30 days. You unlocked the Monk. Honor it.",
        100: "100 days of discipline. The mind is now a weapon."
      }
    }
  },
  {
    id: 'spartan',
    name: 'The Spartan',
    tier: 2,
    unlockLevel: 1,
    unlockCondition: 'boss_10',
    cost: 0,
    emoji: '⚔️',
    style: 'Brutal. Direct. No excuses.',
    buff: { type: 'xp_body', amount: 15 },
    buffDesc: '+15% Body XP',
    quotes: {
      morning: [
        "Pain is weakness leaving. Get up.",
        "Spartans don't ask if they're ready. They go.",
        "Your body is your weapon. Sharpen it."
      ],
      noon: [
        "Spartans don't rest until the mission is done.",
        "Tired? Good. Keep going.",
        "The battlefield doesn't care how you feel."
      ],
      evening: [
        "You trained today. Most didn't. Remember that.",
        "The Spartan sleeps knowing they gave everything.",
        "Soreness is just strength arriving late."
      ],
      streak: {
        3: "3 days. The warrior is waking up.",
        7: "7 days. Your body is changing.",
        30: "30 days. You earned the Spartan's respect.",
        100: "100 days. You ARE the Spartan now."
      }
    }
  },
  {
    id: 'ghost',
    name: 'The Ghost',
    tier: 3,
    unlockLevel: 20,
    cost: 500,
    emoji: '🌸',
    style: 'Legendary. Rare. Speaks only truth.',
    buff: { type: 'xp_all', amount: 25 },
    buffDesc: '+25% ALL XP',
    quotes: {
      morning: [
        "The wind knows your name today. Rise.",
        "A ghost leaves no trace except results.",
        "Honor demands you begin."
      ],
      noon: [
        "A warrior does not wait for permission to be great.",
        "The ghost moves silently. So does progress.",
        "Halfway through. The legend is being written."
      ],
      evening: [
        "The legend grows.",
        "Another day carved into history.",
        "What you did today echoes forward."
      ],
      streak: {
        3: "3 days. The ghost sees you.",
        7: "7 days. The path is becoming clear.",
        30: "30 days. You have become the storm.",
        100: "100 days. You are no longer a student. You are the Ghost."
      }
    }
  }
];

// ─── GEAR DATA ────────────────────────────────────────────────────────────────
const AREA_TO_SLOT = {mind:'head',body:'body',social:'hands',creative:'feet',career:'weapon',finance:'accessory'};
const GEAR = [
  {id:'g_head_1',slot:'head',area:'mind',areaLv:3,name:'Scholar Cap',icon:'🎓',bonus:{xpMult:.05},bonusDesc:'+5% XP'},
  {id:'g_head_2',slot:'head',area:'mind',areaLv:7,name:'Sage Hood',icon:'🧙',bonus:{xpMult:.10,statBonus:{focus:5}},bonusDesc:'+10% XP, +5 Focus'},
  {id:'g_head_3',slot:'head',area:'mind',areaLv:12,name:'Arcane Crown',icon:'👑',bonus:{xpMult:.18,statBonus:{focus:10}},bonusDesc:'+18% XP, +10 Focus'},
  {id:'g_body_1',slot:'body',area:'body',areaLv:3,name:'Training Vest',icon:'🥋',bonus:{xpMult:.05},bonusDesc:'+5% XP'},
  {id:'g_body_2',slot:'body',area:'body',areaLv:7,name:'Iron Plate',icon:'🛡',bonus:{goldMult:.07,statBonus:{hp:5}},bonusDesc:'+7% gold, +5 HP'},
  {id:'g_body_3',slot:'body',area:'body',areaLv:12,name:'Champion Armor',icon:'⚔',bonus:{xpMult:.10,goldMult:.10,statBonus:{hp:10}},bonusDesc:'+10% XP, +10% gold, +10 HP'},
  {id:'g_hands_1',slot:'hands',area:'social',areaLv:3,name:'Leather Grips',icon:'🧤',bonus:{goldMult:.05},bonusDesc:'+5% gold'},
  {id:'g_hands_2',slot:'hands',area:'social',areaLv:7,name:'Silver Gauntlets',icon:'🤝',bonus:{goldMult:.10,statBonus:{social:5}},bonusDesc:'+10% gold, +5 Social'},
  {id:'g_hands_3',slot:'hands',area:'social',areaLv:12,name:'Golden Gloves',icon:'💫',bonus:{xpMult:.05,goldMult:.15,statBonus:{social:10}},bonusDesc:'+5% XP, +15% gold, +10 Social'},
  {id:'g_feet_1',slot:'feet',area:'creative',areaLv:3,name:'Traveler Boots',icon:'👟',bonus:{xpMult:.05},bonusDesc:'+5% XP'},
  {id:'g_feet_2',slot:'feet',area:'creative',areaLv:7,name:'Swift Boots',icon:'👢',bonus:{xpMult:.09,statBonus:{energy:5}},bonusDesc:'+9% XP, +5 Energy'},
  {id:'g_feet_3',slot:'feet',area:'creative',areaLv:12,name:'Phantom Treads',icon:'✨',bonus:{xpMult:.14,statBonus:{energy:10}},bonusDesc:'+14% XP, +10 Energy'},
  {id:'g_weapon_1',slot:'weapon',area:'career',areaLv:3,name:'Iron Stylus',icon:'✏',bonus:{xpMult:.07},bonusDesc:'+7% XP'},
  {id:'g_weapon_2',slot:'weapon',area:'career',areaLv:7,name:'Power Blade',icon:'🗡',bonus:{xpMult:.12,statBonus:{focus:5}},bonusDesc:'+12% XP, +5 Focus'},
  {id:'g_weapon_3',slot:'weapon',area:'career',areaLv:12,name:'Godslayer Pen',icon:'⚔',bonus:{xpMult:.20,statBonus:{focus:10}},bonusDesc:'+20% XP, +10 Focus'},
  {id:'g_acc_1',slot:'accessory',area:'finance',areaLv:3,name:'Lucky Charm',icon:'🍀',bonus:{goldMult:.07},bonusDesc:'+7% gold'},
  {id:'g_acc_2',slot:'accessory',area:'finance',areaLv:7,name:'Gold Ring',icon:'💍',bonus:{goldMult:.12,statBonus:{finance:5}},bonusDesc:'+12% gold, +5 Finance'},
  {id:'g_acc_3',slot:'accessory',area:'finance',areaLv:12,name:'Diamond Sigil',icon:'💎',bonus:{goldMult:.20,statBonus:{finance:10}},bonusDesc:'+20% gold, +10 Finance'},
];

// ─── SKILL TREES ──────────────────────────────────────────────────────────────
const SKILL_TREES = {
  body:[
    {name:'Iron Body',cost:50,bonus:{statBonus:{hp:5}},bonusDesc:'+5 HP'},
    {name:'Endurance',cost:150,bonus:{xpMult:.05},bonusDesc:'+5% XP'},
    {name:'Physical Peak',cost:400,bonus:{statBonus:{hp:8}},bonusDesc:'+8 HP'},
    {name:'Warrior Form',cost:1000,bonus:{goldMult:.08},bonusDesc:'+8% gold'},
    {name:'Titan',cost:2500,bonus:{xpMult:.10,statBonus:{hp:10}},bonusDesc:'+10% XP, +10 HP'},
  ],
  mind:[
    {name:'Focus I',cost:50,bonus:{statBonus:{focus:5}},bonusDesc:'+5 Focus'},
    {name:'Sharp Mind',cost:150,bonus:{xpMult:.05},bonusDesc:'+5% XP'},
    {name:'Deep Focus',cost:400,bonus:{statBonus:{focus:8}},bonusDesc:'+8 Focus'},
    {name:'Clarity',cost:1000,bonus:{goldMult:.08},bonusDesc:'+8% gold'},
    {name:'Sage Mind',cost:2500,bonus:{xpMult:.10,statBonus:{focus:10}},bonusDesc:'+10% XP, +10 Focus'},
  ],
  career:[
    {name:'Pro Skills',cost:50,bonus:{xpMult:.05},bonusDesc:'+5% XP'},
    {name:'Deep Work+',cost:150,bonus:{statBonus:{focus:5}},bonusDesc:'+5 Focus'},
    {name:'Mastery',cost:400,bonus:{xpMult:.08},bonusDesc:'+8% XP'},
    {name:'Expert',cost:1000,bonus:{goldMult:.10},bonusDesc:'+10% gold'},
    {name:'Legend',cost:2500,bonus:{xpMult:.15,statBonus:{focus:8}},bonusDesc:'+15% XP, +8 Focus'},
  ],
  finance:[
    {name:'Saver',cost:50,bonus:{goldMult:.05},bonusDesc:'+5% gold'},
    {name:'Investor',cost:150,bonus:{goldMult:.08},bonusDesc:'+8% gold'},
    {name:'Wealth Builder',cost:400,bonus:{statBonus:{finance:5}},bonusDesc:'+5 Finance'},
    {name:'Gold Magnet',cost:1000,bonus:{goldMult:.12},bonusDesc:'+12% gold'},
    {name:'Tycoon',cost:2500,bonus:{goldMult:.20,statBonus:{finance:8}},bonusDesc:'+20% gold, +8 Finance'},
  ],
  social:[
    {name:'Charming',cost:50,bonus:{statBonus:{social:5}},bonusDesc:'+5 Social'},
    {name:'Networker',cost:150,bonus:{goldMult:.05},bonusDesc:'+5% gold'},
    {name:'Influencer',cost:400,bonus:{statBonus:{social:8}},bonusDesc:'+8 Social'},
    {name:'Leader',cost:1000,bonus:{xpMult:.05},bonusDesc:'+5% XP'},
    {name:'Sovereign',cost:2500,bonus:{xpMult:.10,statBonus:{social:10}},bonusDesc:'+10% XP, +10 Social'},
  ],
  creative:[
    {name:'Inspired',cost:50,bonus:{xpMult:.05},bonusDesc:'+5% XP'},
    {name:'Flow State',cost:150,bonus:{statBonus:{energy:5}},bonusDesc:'+5 Energy'},
    {name:'Artist',cost:400,bonus:{xpMult:.08},bonusDesc:'+8% XP'},
    {name:'Visionary',cost:1000,bonus:{statBonus:{energy:8}},bonusDesc:'+8 Energy'},
    {name:'Genius',cost:2500,bonus:{xpMult:.15,statBonus:{energy:10}},bonusDesc:'+15% XP, +10 Energy'},
  ],
};

// ─── RUNE STONES ──────────────────────────────────────────────────────────────
const RUNES = [
  {id:'rune_flame',name:'Flame Rune',icon:'🔥',desc:'+10% all XP',bonus:{xpMult:.10},price:200},
  {id:'rune_gold',name:'Gold Rune',icon:'💰',desc:'+15% gold earned',bonus:{goldMult:.15},price:250},
  {id:'rune_void',name:'Void Rune',icon:'🌑',desc:'+5% XP, +5% gold',bonus:{xpMult:.05,goldMult:.05},price:300},
  {id:'rune_storm',name:'Storm Rune',icon:'⚡',desc:'+12% all XP',bonus:{xpMult:.12},price:350},
  {id:'rune_blood',name:'Blood Rune',icon:'💉',desc:'+8% XP, +8 HP',bonus:{xpMult:.08,statBonus:{hp:8}},price:350},
  {id:'rune_arcane',name:'Arcane Rune',icon:'🌟',desc:'+20% XP, +5% gold',bonus:{xpMult:.20,goldMult:.05},price:500},
];

const STARTER_AVATAR_ITEMS = ['hair_buzz', 'hair_bun', 'top_tank_white', 'bottom_jeans_blue', 'bottom_denim_shorts', 'shoes_basic'];
const AVATAR_ITEMS = [
  { id: 'avatar_neon_visor', name: 'Neon Visor', desc: 'A subtle blue visor for your pixel character.', slot: 'accessory', price: 180, icon: '▰' },
  { id: 'avatar_blue_aura', name: 'Blue Aura', desc: 'A calm electric glow around your character.', slot: 'aura', price: 260, icon: '✦' },
];

function defaultCharacter(presentation = 'masculine') {
  const resolved = presentation === 'feminine' ? 'feminine' : 'masculine';
  return {
    presentation: resolved,
    direction: 'front',
    equipped: {
      hair: resolved === 'feminine' ? 'hair_bun' : 'hair_buzz',
      top: 'top_tank_white',
      bottom: resolved === 'feminine' ? 'bottom_denim_shorts' : 'bottom_jeans_blue',
      shoes: 'shoes_basic',
      accessory: null,
      aura: null,
    },
  };
}

// ─── STORAGE MANAGEMENT ──────────────────────────────────────────────────────
function load() {
  try {
    const d = localStorage.getItem(activeStorageKey) || (activeStorageKey === PENDING_KEY ? localStorage.getItem(LEGACY_KEY) : null);
    return d ? JSON.parse(d) : null;
  } catch {
    return null;
  }
}

function save() {
  if (accountDeletionInProgress) return;
  try {
    S.schemaVersion = SCHEMA_VERSION;
    S.updatedAt = new Date().toISOString();
    const json = JSON.stringify(S);
    localStorage.setItem(activeStorageKey, json);
    // Never push while a migration choice is pending: the main process would
    // route the guest profile into the account's disk file and cloud row.
    if (!migrationInProgress && window.electron && window.electron.saveData) {
      window.electron.saveData(S, currentAuthUser?.id || null).catch(() => {});
    }
  } catch (err) {
    console.error('Save failed:', err);
    if (typeof toast === 'function') toast('Save failed — storage may be full', 'ach');
  }
}

async function loadFromDisk(expectedUserId = null) {
  const localState = load();
  if (window.electron && window.electron.loadData) {
    try {
      const r = await window.electron.loadData(expectedUserId);
      if (r && r.success && r.data) {
        const diskTime = Date.parse(r.data.updatedAt || '') || 0;
        const localTime = Date.parse(localState && localState.updatedAt || '') || 0;
        return diskTime >= localTime ? r.data : localState;
      }
    } catch {}
  }
  return localState;
}

let S = load();

// ─── DEFAULTS & STATE ────────────────────────────────────────────────────────
function defaultState(name = 'Player', cls = 'Builder') {
  return {
    schemaVersion: SCHEMA_VERSION,
    name,
    cls,
    experienceMode: 'adventure',
    displayMode: 'cyber',
    minimalTheme: 'warm',
    level: 1,
    xp: 0,
    xpNext: 1000,
    totalXp: 0,
    gold: 200,
    streak: 0,
    lastDate: today(),
    questsDone: 0,
    bossDone: 0,
    activeCoach: 'sensei',
    coachBondDays: {},
    unlockedCoaches: ['sensei'],
    focusArea: '',
    theme: 'axiom',
    faction: null,
    boosts: [],
    inventory: { themes: ['axiom'], customs: [], avatarItems: [...STARTER_AVATAR_ITEMS] },
    character: defaultCharacter(),
    preferences: { sfxEnabled: true },
    tutorial: makeTutorialState(),
    generatedHabitIds: [],
    streakBonusClaimed7: false,
    streakBonusClaimed30: false,
    stats: { hp: 75, focus: 75, energy: 75, social: 75, finance: 75 },
    areas: [
      { id: 'body', name: 'Body', lv: 1, xp: 0, next: 500, color: '#ff5555' },
      { id: 'mind', name: 'Mind', lv: 1, xp: 0, next: 500, color: '#8b7fff' },
      { id: 'career', name: 'Career', lv: 1, xp: 0, next: 500, color: '#4a9eff' },
      { id: 'finance', name: 'Finance', lv: 1, xp: 0, next: 500, color: '#f5a623' },
      { id: 'social', name: 'Social', lv: 1, xp: 0, next: 500, color: '#1fd68a' },
      { id: 'creative', name: 'Creative', lv: 1, xp: 0, next: 500, color: '#e05c8a' },
    ],
    debuffs: [],
    habits: [
      {
        id: 'h1',
        name: 'Plan the day in 3 lines',
        area: 'mind',
        rarity: 'B',
        xp: 40,
        penalty: 8,
        pStat: 'energy',
        dates: [],
      },
      {
        id: 'h2',
        name: 'Move for 10 minutes',
        area: 'body',
        rarity: 'B',
        xp: 60,
        penalty: 10,
        pStat: 'hp',
        dates: [],
      },
      {
        id: 'h3',
        name: 'Focus for 20 minutes',
        area: 'career',
        rarity: 'A',
        xp: 60,
        penalty: 10,
        pStat: 'focus',
        dates: [],
      },
      {
        id: 'h4',
        name: 'Read 5 pages',
        area: 'mind',
        rarity: 'C',
        xp: 30,
        penalty: 5,
        pStat: 'focus',
        dates: [],
      },
      {
        id: 'h5',
        name: 'Add one healthy choice',
        area: 'body',
        rarity: 'C',
        xp: 30,
        penalty: 5,
        pStat: 'hp',
        dates: [],
      },
      {
        id: 'h6',
        name: 'Write one sentence',
        area: 'mind',
        rarity: 'C',
        xp: 20,
        penalty: 3,
        pStat: 'focus',
        dates: [],
      },
      {
        id: 'h7',
        name: 'Cold shower',
        area: 'body',
        rarity: 'C',
        xp: 20,
        penalty: 2,
        pStat: 'energy',
        dates: [],
      },
    ],
    quests: [
      {
        id: 'q1',
        title: 'Publish YouTube video',
        desc: 'Script, record, edit, publish.',
        type: 'main',
        area: 'creative',
        xp: 200,
        gold: 100,
        status: 'active',
        subtasks: [
          { id: 's1', title: 'Write script', done: false },
          { id: 's2', title: 'Record', done: false },
          { id: 's3', title: 'Edit & publish', done: false },
        ],
        createdAt: today(),
      },
      {
        id: 'q2',
        title: 'Read Deep Work',
        desc: 'Finish the book and take notes.',
        type: 'side',
        area: 'mind',
        xp: 80,
        gold: 20,
        status: 'active',
        subtasks: [],
        createdAt: today(),
      },
      {
        id: 'q3',
        title: '30-day no social media',
        desc: 'Zero social media for 30 days.',
        type: 'epic',
        area: 'mind',
        xp: 400,
        gold: 500,
        status: 'active',
        subtasks: [],
        createdAt: today(),
      },
      {
        id: 'q4',
        title: 'Hit $1,000 MRR',
        desc: 'Monthly recurring revenue goal.',
        type: 'boss',
        area: 'finance',
        xp: 1000,
        gold: 1000,
        status: 'active',
        subtasks: [
          { id: 's4', title: 'First $100', done: false },
          { id: 's5', title: 'First $500', done: false },
          { id: 's6', title: 'Hit $1,000/mo', done: false },
        ],
        createdAt: today(),
      },
      {
        id: 'q5',
        title: 'Reach 1,000 subscribers',
        desc: 'Grow channel to 1K.',
        type: 'side',
        area: 'creative',
        xp: 150,
        gold: 50,
        status: 'active',
        subtasks: [],
        createdAt: today(),
      },
    ],
    achievements: buildAchs(),
    dayRecords: [
      { date: today(), habitsCompleted: [], questsCompleted: [], xpEarned: 0, focusNote: '' },
    ],
    focusNote: '',
    equippedGear: {},
    unlockedSkillNodes: {},
    runes: [],
    lateLogCount: 0,
    earlyMorningCount: 0,
    hadStreakReset: false,
    dailyChallenge: null,
    setupDone: false,
    weekPlan: { Mon:[], Tue:[], Wed:[], Thu:[], Fri:[], Sat:[], Sun:[] },
    activityLog: [],
    activityDates: [],
    rewardLedger: [],
    updatedAt: new Date().toISOString(),
  };
}

function isDateString(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || '')) && !Number.isNaN(Date.parse(`${value}T00:00:00`));
}

function normalizeStateInPlace() {
  if (!S || typeof S !== 'object' || Array.isArray(S)) S = defaultState();
  const allowedClasses = new Set(['Builder', 'Creator', 'Athlete', 'Scholar', 'Entrepreneur', 'Wildcard']);
  const allowedAreas = new Set(['body', 'mind', 'career', 'finance', 'social', 'creative']);
  const allowedQuestTypes = new Set(['side', 'main', 'epic', 'boss']);
  const allowedRarities = new Set(['C', 'B', 'A', 'S']);

  S.name = sanitizeText(S.name || 'Player', 48) || 'Player';
  S.setupDone = S.setupDone === true;
  const allowedPurposes = new Set(['consistency', 'focus', 'goals', 'balance']);
  const allowedSchedules = new Set(['morning', 'workday', 'evening', 'flexible']);
  S.onboarding = S.onboarding && typeof S.onboarding === 'object' ? {
    purpose: allowedPurposes.has(S.onboarding.purpose) ? S.onboarding.purpose : 'consistency',
    schedule: allowedSchedules.has(S.onboarding.schedule) ? S.onboarding.schedule : 'flexible',
    completedAt: typeof S.onboarding.completedAt === 'string' ? S.onboarding.completedAt.slice(0, 40) : '',
  } : undefined;
  S.cls = allowedClasses.has(S.cls) ? S.cls : 'Builder';
  S.schemaVersion = SCHEMA_VERSION;
  S.experienceMode = S.experienceMode === 'focus' || S.displayMode === 'minimal' ? 'focus' : 'adventure';
  S.displayMode = S.experienceMode === 'focus' ? 'minimal' : 'cyber';
  S.minimalTheme = ['warm', 'mono', 'sage'].includes(S.minimalTheme) ? S.minimalTheme : 'warm';
  S.lastAllDoneDate = isDateString(S.lastAllDoneDate) ? S.lastAllDoneDate : '';
  S.focusArea = allowedAreas.has(S.focusArea) ? S.focusArea : '';
  S.level = Math.round(clampNumber(S.level, 1, 999, 1));
  S.xp = Math.round(clampNumber(S.xp, 0, 1e9, 0));
  S.xpNext = Math.round(clampNumber(S.xpNext, 100, 1e9, xpForLevel(S.level)));
  S.totalXp = Math.round(clampNumber(S.totalXp, 0, 1e12, S.xp));
  S.gold = Math.round(clampNumber(S.gold, 0, 1e9, 200));
  S.streak = Math.round(clampNumber(S.streak, 0, 100000, 0));
  S.questsDone = Math.round(clampNumber(S.questsDone, 0, 1e9, 0));
  S.bossDone = Math.round(clampNumber(S.bossDone, 0, 1e9, 0));
  S.lastDate = isDateString(S.lastDate) ? S.lastDate : today();

  const statDefaults = defaultState().stats;
  S.stats = S.stats && typeof S.stats === 'object' ? S.stats : statDefaults;
  Object.keys(statDefaults).forEach(key => { S.stats[key] = clampNumber(S.stats[key], 0, 100, statDefaults[key]); });

  const defaultAreas = defaultState().areas;
  const savedAreas = Array.isArray(S.areas) ? S.areas : [];
  S.areas = defaultAreas.map(base => {
    const saved = savedAreas.find(a => a && a.id === base.id) || {};
    const savedLevel = Math.round(clampNumber(saved.lv, 1, 999, 1));
    const savedXp = Math.round(clampNumber(saved.xp, 0, 1e9, 0));
    let derivedTotal = savedXp;
    for (let level = 1, threshold = 500; level < savedLevel; level++, threshold += 200) derivedTotal += threshold;
    return {
      ...base,
      lv: savedLevel,
      xp: savedXp,
      next: Math.round(clampNumber(saved.next, 100, 1e9, 500)),
      totalXp: Math.round(clampNumber(saved.totalXp, 0, 1e12, derivedTotal)),
    };
  });

  const seenHabitIds = new Set();
  S.habits = (Array.isArray(S.habits) ? S.habits : []).slice(0, 200).map((habit, index) => {
    const rawId = safeId(habit && habit.id, `habit${index}`);
    const id = seenHabitIds.has(rawId) ? `habit_${nanoid()}` : rawId;
    seenHabitIds.add(id);
    const area = allowedAreas.has(habit && habit.area) ? habit.area : 'mind';
    return {
      id,
      name: sanitizeText(habit && habit.name, 100) || 'Untitled habit',
      cue: sanitizeText(habit && habit.cue, 120),
      area,
      rarity: allowedRarities.has(habit && habit.rarity) ? habit.rarity : 'C',
      xp: ({ C: 15, B: 25, A: 40, S: 60 })[allowedRarities.has(habit && habit.rarity) ? habit.rarity : 'C'],
      penalty: 0,
      pStat: ({ body: 'hp', mind: 'focus', career: 'focus', finance: 'finance', social: 'social', creative: 'energy' })[area],
      dates: [...new Set(Array.isArray(habit && habit.dates) ? habit.dates.filter(isDateString) : [])].slice(-1000),
      active: habit && habit.active !== false,
      createdAt: isDateString(habit && habit.createdAt) ? habit.createdAt : undefined,
    };
  });

  const seenQuestIds = new Set();
  S.quests = (Array.isArray(S.quests) ? S.quests : []).slice(0, 500).map((quest, index) => {
    const rawId = safeId(quest && quest.id, `quest${index}`);
    const id = seenQuestIds.has(rawId) ? `quest_${nanoid()}` : rawId;
    seenQuestIds.add(id);
    const type = allowedQuestTypes.has(quest && quest.type) ? quest.type : 'side';
    const area = allowedAreas.has(quest && quest.area) ? quest.area : 'mind';
    const subtasks = (Array.isArray(quest && quest.subtasks) ? quest.subtasks : []).slice(0, 50).map((subtask, subIndex) => ({
      id: safeId(subtask && subtask.id, `step${subIndex}`),
      title: sanitizeText(subtask && subtask.title, 120) || `Step ${subIndex + 1}`,
      done: !!(subtask && subtask.done),
    }));
    return {
      id,
      title: sanitizeText(quest && quest.title, 120) || 'Untitled goal',
      desc: sanitizeText(quest && quest.desc, 500),
      type,
      area,
      xp: ({ side: 40, main: 90, epic: 180, boss: 300 })[type],
      gold: ({ side: 10, main: 25, epic: 60, boss: 120 })[type],
      status: quest && quest.status === 'completed' ? 'completed' : 'active',
      subtasks,
      createdAt: isDateString(quest && quest.createdAt) ? quest.createdAt : today(),
      completedAt: isDateString(quest && quest.completedAt) ? quest.completedAt : undefined,
      rewardRuneId: quest && quest.rewardRuneId ? safeId(quest.rewardRuneId, 'rune') : undefined,
    };
  });

  S.dayRecords = (Array.isArray(S.dayRecords) ? S.dayRecords : []).filter(r => r && isDateString(r.date)).slice(-730).map(record => ({
    date: record.date,
    habitsCompleted: [...new Set(Array.isArray(record.habitsCompleted) ? record.habitsCompleted.map(id => safeId(id)) : [])].slice(0, 200),
    questsCompleted: [...new Set(Array.isArray(record.questsCompleted) ? record.questsCompleted.map(id => safeId(id)) : [])].slice(0, 200),
    xpEarned: Math.round(clampNumber(record.xpEarned, 0, 1e7, 0)),
    focusNote: sanitizeText(record.focusNote, 1000),
  }));
  if (!S.dayRecords.some(r => r.date === today())) S.dayRecords.push({ date: today(), habitsCompleted: [], questsCompleted: [], xpEarned: 0, focusNote: '' });

  const blankWeek = { Mon: [], Tue: [], Wed: [], Thu: [], Fri: [], Sat: [], Sun: [] };
  const savedWeek = S.weekPlan && typeof S.weekPlan === 'object' ? S.weekPlan : blankWeek;
  Object.keys(blankWeek).forEach(day => {
    blankWeek[day] = (Array.isArray(savedWeek[day]) ? savedWeek[day] : []).slice(0, 100).map((task, index) => ({
      id: safeId(task && task.id, `task${index}`),
      text: sanitizeText(task && task.text, 160) || 'Untitled task',
      time: /^\d{2}:\d{2}$/.test(String(task && task.time || '')) ? task.time : '',
      done: !!(task && task.done),
      createdAt: isDateString(task && task.createdAt) ? task.createdAt : today(),
      completedAt: isDateString(task && task.completedAt) ? task.completedAt : undefined,
    }));
  });
  S.weekPlan = blankWeek;

  S.activityLog = (Array.isArray(S.activityLog) ? S.activityLog : []).filter(e => e && isDateString(e.date)).slice(-5000).map(event => ({
    id: safeId(event.id, 'event'), date: event.date, type: sanitizeText(event.type, 24),
    sourceId: safeId(event.sourceId, 'source'), area: allowedAreas.has(event.area) ? event.area : '',
    questType: allowedQuestTypes.has(event.questType) ? event.questType : '',
    hour: Math.round(clampNumber(event.hour, 0, 23, 12)),
  }));
  S.activityDates = [...new Set((Array.isArray(S.activityDates) ? S.activityDates : []).filter(isDateString))].slice(-1000);
  S.rewardLedger = (Array.isArray(S.rewardLedger) ? S.rewardLedger : []).filter(e => e && isDateString(e.date)).slice(-5000).map(entry => ({
    id: safeId(entry.id, 'reward'), sourceType: sanitizeText(entry.sourceType, 24), sourceId: safeId(entry.sourceId, 'source'),
    date: entry.date, xp: Math.round(clampNumber(entry.xp, 0, 1e6, 0)), gold: Math.round(clampNumber(entry.gold, 0, 1e6, 0)),
    areaId: allowedAreas.has(entry.areaId) ? entry.areaId : '', areaXp: Math.round(clampNumber(entry.areaXp, 0, 1e6, 0)),
  }));

  const knownCoachIds = new Set(COACHES.map(coach => coach.id));
  S.unlockedCoaches = [...new Set((Array.isArray(S.unlockedCoaches) ? S.unlockedCoaches : ['sensei'])
    .filter(id => knownCoachIds.has(id)))];
  if (!S.unlockedCoaches.includes('sensei')) S.unlockedCoaches.unshift('sensei');
  S.activeCoach = knownCoachIds.has(S.activeCoach) && S.unlockedCoaches.includes(S.activeCoach) ? S.activeCoach : 'sensei';
  const savedBondDays = S.coachBondDays && typeof S.coachBondDays === 'object' && !Array.isArray(S.coachBondDays) ? S.coachBondDays : {};
  S.coachBondDays = {};
  knownCoachIds.forEach(id => { S.coachBondDays[id] = Math.round(clampNumber(savedBondDays[id], 0, 100000, 0)); });

  const legacyThemes = {
    'cyber-blue': 'axiom', 'matrix-green': 'phantom', 'sunset-pink': 'ember',
    'midnight-purple': 'void', 'crimson-red': 'bloodpact', 'gold-luxe': 'sovereign', nature: 'wilds',
  };
  S.theme = legacyThemes[S.theme] || S.theme;
  const knownThemes = new Set(Object.keys(THEMES));
  S.theme = knownThemes.has(S.theme) ? S.theme : 'axiom';
  const knownFactions = new Set(FACTIONS.map(faction => faction.id));
  S.faction = knownFactions.has(S.faction) ? S.faction : null;

  S.boosts = (Array.isArray(S.boosts) ? S.boosts : []).slice(0, 100).map((boost, index) => ({
    id: safeId(boost && boost.id, `boost${index}`),
    name: sanitizeText(boost && boost.name, 80) || 'XP boost',
    type: boost && boost.type === 'xp' ? 'xp' : 'xp',
    mult: clampNumber(boost && boost.mult, 1, 5, 1),
    expiresAt: Math.round(clampNumber(boost && boost.expiresAt, 0, Date.now() + 7 * 86400000, 0)),
    paused: !!(boost && boost.paused),
    remainingMs: Math.round(clampNumber(boost && boost.remainingMs, 0, 7 * 86400000, 0)),
  })).filter(boost => boost.paused ? boost.remainingMs > 0 : boost.expiresAt > Date.now());
  S.debuffs = (Array.isArray(S.debuffs) ? S.debuffs : []).slice(0, 20).map((debuff, index) => ({
    id: safeId(debuff && debuff.id, `debuff${index}`),
    source: safeId(debuff && debuff.source, 'source'),
    name: sanitizeText(debuff && debuff.name, 100) || 'Temporary debuff',
    amount: Math.round(clampNumber(debuff && debuff.amount, 0, 100, 0)),
    stat: ['hp', 'focus', 'energy', 'social', 'finance'].includes(debuff && debuff.stat) ? debuff.stat : 'focus',
  }));
  const knownRuneIds = new Set(RUNES.map(rune => rune.id));
  S.runes = (Array.isArray(S.runes) ? S.runes : []).slice(0, 500)
    .filter(rune => rune && knownRuneIds.has(rune.runeId))
    .map((rune, index) => ({ id: safeId(rune.id, `ownedRune${index}`), runeId: rune.runeId, active: !!rune.active }));
  let activeRuneCount = 0;
  S.runes.forEach(rune => { if (rune.active && ++activeRuneCount > 3) rune.active = false; });

  const knownGearIds = new Set(GEAR.map(gear => gear.id));
  const savedGear = S.equippedGear && typeof S.equippedGear === 'object' && !Array.isArray(S.equippedGear) ? S.equippedGear : {};
  S.equippedGear = {};
  GEAR.forEach(gear => { if (savedGear[gear.slot] === gear.id && knownGearIds.has(gear.id)) S.equippedGear[gear.slot] = gear.id; });
  const savedNodes = S.unlockedSkillNodes && typeof S.unlockedSkillNodes === 'object' && !Array.isArray(S.unlockedSkillNodes) ? S.unlockedSkillNodes : {};
  S.unlockedSkillNodes = {};
  Object.entries(SKILL_TREES).forEach(([areaId, nodes]) => {
    S.unlockedSkillNodes[areaId] = [...new Set((Array.isArray(savedNodes[areaId]) ? savedNodes[areaId] : [])
      .map(value => Number(value)).filter(index => Number.isInteger(index) && index >= 0 && index < nodes.length))];
  });

  const savedAchievements = new Map((Array.isArray(S.achievements) ? S.achievements : []).map(achievement => [achievement && achievement.id, achievement]));
  S.achievements = buildAchs().map(achievement => ({
    ...achievement,
    unlocked: !!(savedAchievements.get(achievement.id) && savedAchievements.get(achievement.id).unlocked),
    unlockedAt: isDateString(savedAchievements.get(achievement.id) && savedAchievements.get(achievement.id).unlockedAt)
      ? savedAchievements.get(achievement.id).unlockedAt : undefined,
  }));
  S.generatedHabitIds = Array.isArray(S.generatedHabitIds) ? S.generatedHabitIds.map(id => safeId(id)).slice(0, 200) : [];
  S.inventory = S.inventory && typeof S.inventory === 'object' ? S.inventory : { themes: ['axiom'], customs: [], avatarItems: [] };
  S.inventory.themes = Array.isArray(S.inventory.themes)
    ? [...new Set(S.inventory.themes.map(t => legacyThemes[sanitizeText(t, 40)] || sanitizeText(t, 40)).filter(t => knownThemes.has(t)))].slice(0, 50)
    : ['axiom'];
  if (!S.inventory.themes.includes('axiom')) S.inventory.themes.unshift('axiom');
  S.inventory.customs = Array.isArray(S.inventory.customs) ? S.inventory.customs.map(t => sanitizeText(t, 60)).slice(0, 100) : [];
  const purchasableAvatarIds = new Set(AVATAR_ITEMS.map(item => item.id));
  const savedAvatarItems = Array.isArray(S.inventory.avatarItems) ? S.inventory.avatarItems.map(id => sanitizeText(id, 60)) : [];
  S.inventory.avatarItems = [...new Set([...STARTER_AVATAR_ITEMS, ...savedAvatarItems.filter(id => purchasableAvatarIds.has(id))])];

  const savedPresentation = S.character && S.character.presentation === 'feminine' ? 'feminine' : 'masculine';
  const baseCharacter = defaultCharacter(savedPresentation);
  const savedEquipped = S.character && S.character.equipped && typeof S.character.equipped === 'object' ? S.character.equipped : {};
  const ownedAvatarItems = new Set(S.inventory.avatarItems);
  baseCharacter.equipped.accessory = ownedAvatarItems.has(savedEquipped.accessory) && savedEquipped.accessory === 'avatar_neon_visor' ? savedEquipped.accessory : null;
  baseCharacter.equipped.aura = ownedAvatarItems.has(savedEquipped.aura) && savedEquipped.aura === 'avatar_blue_aura' ? savedEquipped.aura : null;
  S.character = baseCharacter;
  S.preferences = S.preferences && typeof S.preferences === 'object' ? S.preferences : {};
  S.preferences.sfxEnabled = S.preferences.sfxEnabled !== false;
  const savedReminders = S.preferences.reminders && typeof S.preferences.reminders === 'object' ? S.preferences.reminders : {};
  S.preferences.reminders = {
    enabled: savedReminders.enabled === true,
    time: /^([01]\d|2[0-3]):[0-5]\d$/.test(savedReminders.time) ? savedReminders.time : defaultReminderTime(),
    streakGuard: savedReminders.streakGuard !== false,
  };
  S.lastReminderDate = isDateString(S.lastReminderDate) ? S.lastReminderDate : '';
  S.lastStreakWarnDate = isDateString(S.lastStreakWarnDate) ? S.lastStreakWarnDate : '';
  const savedTutorial = S.tutorial && typeof S.tutorial === 'object' && !Array.isArray(S.tutorial) ? S.tutorial : {};
  const fallbackTutor = savedPresentation === 'feminine' ? 'eva' : 'david';
  S.tutorial = {
    tutorId: TUTORS[savedTutorial.tutorId] ? savedTutorial.tutorId : fallbackTutor,
    completedVersion: Math.round(clampNumber(savedTutorial.completedVersion, 0, 1000, 0)),
    skippedVersion: Math.round(clampNumber(savedTutorial.skippedVersion, 0, 1000, 0)),
    currentStep: Math.round(clampNumber(savedTutorial.currentStep, 0, 7, 0)),
    startedAt: typeof savedTutorial.startedAt === 'string' ? savedTutorial.startedAt.slice(0, 40) : '',
    completedAt: typeof savedTutorial.completedAt === 'string' ? savedTutorial.completedAt.slice(0, 40) : '',
    skippedAt: typeof savedTutorial.skippedAt === 'string' ? savedTutorial.skippedAt.slice(0, 40) : '',
    autoStart: savedTutorial.autoStart === true,
  };
  if (S.tutorial.completedVersion >= TUTORIAL_VERSION || S.tutorial.skippedVersion >= TUTORIAL_VERSION) S.tutorial.autoStart = false;
  S.avatar = typeof S.avatar === 'string' && /^data:image\/(?:png|jpeg|webp);base64,/i.test(S.avatar) && S.avatar.length < 1500000 ? S.avatar : null;
  S.customColor = /^#[0-9a-f]{6}$/i.test(String(S.customColor || '')) ? S.customColor : '#4a9eff';
  const generatedChallenge = generateDailyChallenge(today());
  generatedChallenge.completed = !!(S.dailyChallenge && S.dailyChallenge.date === today() && S.dailyChallenge.id === generatedChallenge.id && S.dailyChallenge.completed);
  S.dailyChallenge = generatedChallenge;
}

function buildAchs() {
  return [
    {
      id: 'streak_7',
      name: 'Week Warrior',
      desc: '7-day habit streak',
      cond: 'streak >= 7',
      rarity: 'C',
      xpR: 100,
      unlocked: false,
    },
    {
      id: 'streak_30',
      name: 'Iron Will',
      desc: '30-day streak',
      cond: 'streak >= 30',
      rarity: 'S',
      xpR: 1000,
      unlocked: false,
    },
    {
      id: 'streak_100',
      name: 'The 1%',
      desc: '100-day streak',
      cond: 'streak >= 100',
      rarity: 'S',
      xpR: 3000,
      unlocked: false,
    },
    {
      id: 'first_quest',
      name: 'First Blood',
      desc: 'Complete your first goal',
      cond: 'goals completed >= 1',
      rarity: 'C',
      xpR: 100,
      unlocked: false,
    },
    {
      id: 'boss_slayer',
      name: 'Boss Slayer',
      desc: 'Complete 3 milestone goals',
      cond: 'milestone goals >= 3',
      rarity: 'A',
      xpR: 750,
      unlocked: false,
    },
    {
      id: 'level_20',
      name: 'Legend',
      desc: 'Reach Level 20',
      cond: 'level >= 20',
      rarity: 'S',
      xpR: 2000,
      unlocked: false,
    },
    {
      id: 'sovereign',
      name: 'Sovereign',
      desc: 'All areas at Lv 10+',
      cond: 'all areas lv10',
      rarity: 'S',
      xpR: 5000,
      unlocked: false,
    },
    {
      id: 'polymath',
      name: 'Polymath',
      desc: '3 areas at Level 10',
      cond: '3 areas lv10',
      rarity: 'A',
      xpR: 600,
      unlocked: false,
    },
    {
      id: 'deep_10',
      name: 'Deep Work I',
      desc: '10 deep work sessions',
      cond: 'deep work x10',
      rarity: 'B',
      xpR: 200,
      unlocked: false,
    },
    {
      id: 'deep_100',
      name: 'Deep Work II',
      desc: '100 deep work sessions',
      cond: 'deep work x100',
      rarity: 'A',
      xpR: 600,
      unlocked: false,
    },
    {
      id: 'clean_7',
      name: 'Clean Eater',
      desc: 'No junk food 7 days',
      cond: 'no junk x7',
      rarity: 'C',
      xpR: 80,
      unlocked: false,
    },
    {
      id: 'scribe_7',
      name: 'Scribe',
      desc: 'Journal 7 days',
      cond: 'journal x7',
      rarity: 'C',
      xpR: 80,
      unlocked: false,
    },
    {
      id: 'cold_14',
      name: 'Cold Blood',
      desc: 'Cold shower 14 days',
      cond: 'cold shower x14',
      rarity: 'A',
      xpR: 350,
      unlocked: false,
    },
    {
      id: 'am_30',
      name: 'AM Operator',
      desc: 'Morning routine 30×',
      cond: 'morning x30',
      rarity: 'C',
      xpR: 150,
      unlocked: false,
    },
    {
      id: 'gym_20',
      name: 'Gym Rat',
      desc: 'Exercise 20 days/month',
      cond: 'exercise 20/mo',
      rarity: 'C',
      xpR: 120,
      unlocked: false,
    },
    {
      id: 'first_video',
      name: 'Creator',
      desc: 'Publish first video',
      cond: 'main creative goal done',
      rarity: 'B',
      xpR: 200,
      unlocked: false,
    },
    {
      id: 'subs_1k',
      name: '1K Club',
      desc: 'Complete the 1,000 subscribers goal',
      cond: '1k subscribers goal done',
      rarity: 'B',
      xpR: 300,
      unlocked: false,
    },
    {
      id: 'subs_10k',
      name: '10K Creator',
      desc: 'Complete the 10,000 subscribers goal',
      cond: '10k subscribers goal done',
      rarity: 'A',
      xpR: 700,
      unlocked: false,
    },
    {
      id: 'mrr_1k',
      name: 'Money Printer',
      desc: 'Complete the $1K MRR milestone goal',
      cond: 'mrr boss done',
      rarity: 'A',
      xpR: 800,
      unlocked: false,
    },
    {
      id: 'no_signal',
      name: 'No Signal',
      desc: '30-day no social done',
      cond: 'epic social done',
      rarity: 'S',
      xpR: 1500,
      unlocked: false,
    },
    {
      id: 'reader_5',
      name: 'Reader I',
      desc: 'Complete 5 book goals',
      cond: 'book goals >= 5',
      rarity: 'B',
      xpR: 200,
      unlocked: false,
    },
    {
      id: 'monk_mode',
      name: 'Monk Mode',
      desc: 'All habits 7 days straight',
      cond: 'all habits 7 consecutive',
      rarity: 'B',
      xpR: 300,
      unlocked: false,
    },
    {
      id: 'resilient',
      name: 'Resilient',
      desc: 'Rebuild streak after break',
      cond: 'streak reset then >= 3',
      rarity: 'B',
      xpR: 150,
      unlocked: false,
    },
    {
      id: 'night_owl',
      name: 'Night Owl',
      desc: 'Log activity after midnight 5×',
      cond: 'late logs >= 5',
      rarity: 'B',
      xpR: 120,
      unlocked: false,
    },
    {
      id: 'budget_30',
      name: 'Budget Lock',
      desc: 'Finance habit 30 days',
      cond: 'finance habit x30',
      rarity: 'B',
      xpR: 250,
      unlocked: false,
    },
    {
      id: 'silent_mind',
      name: 'Silent Mind',
      desc: 'Meditation habit 30 days',
      cond: 'meditation x30',
      rarity: 'A',
      xpR: 500,
      unlocked: false,
    },
    {
      id: 'early_bird',
      name: 'Early Bird',
      desc: 'Morning routine before 7am × 10',
      cond: 'early morning x10',
      rarity: 'A',
      xpR: 400,
      unlocked: false,
    },
    {
      id: 'debt_zero',
      name: 'Debt Zero',
      desc: 'Complete a debt payoff goal',
      cond: 'debt goal done',
      rarity: 'C',
      xpR: 150,
      unlocked: false,
    },
    {
      id: 'social_regen',
      name: 'Social Regen',
      desc: 'Complete a social goal',
      cond: 'social goal done',
      rarity: 'C',
      xpR: 80,
      unlocked: false,
    },
    {
      id: 'hydrated',
      name: 'Hydrated',
      desc: 'Water habit 7 days',
      cond: 'water x7',
      rarity: 'C',
      xpR: 60,
      unlocked: false,
    },
    {
      id: 'ghost_proto',
      name: 'Ghost Protocol',
      desc: '60-day no social challenge',
      cond: 'epic 60d social done',
      rarity: 'S',
      xpR: 2500,
      unlocked: false,
    },
    {
      id: 'the_grind',
      name: 'The Grind',
      desc: 'Complete 50 habits total',
      cond: 'total habits >= 50',
      rarity: 'B',
      xpR: 400,
      unlocked: false,
    },
  ];
}

function dateKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function today() {
  return dateKey();
}

function nanoid() {
  return Math.random().toString(36).slice(2, 9) + Date.now().toString(36);
}

function hasConsecutiveDays(dates, n) {
  if (!dates || dates.length < n) return false;
  const sorted = [...new Set(dates)].sort();
  let count = 1;
  for (let i = 1; i < sorted.length; i++) {
    const diff = Math.round((new Date(sorted[i]) - new Date(sorted[i - 1])) / 86400000);
    if (diff === 1) { if (++count >= n) return true; }
    else count = 1;
  }
  return count >= n;
}

function hasAllHabitsConsecutive(habits, n) {
  if (!habits.length) return false;
  const sets = habits.map(h => new Set(h.dates));
  const common = [...sets[0]].filter(d => sets.every(s => s.has(d)));
  return hasConsecutiveDays(common, n);
}

const DAILY_CHALLENGES = [
  { id: 'all_habits', text: 'Complete all your active habits today', xpBonus: 80 },
  { id: 'quest_side', text: 'Finish any small goal', xpBonus: 50 },
  { id: 'three_before_noon', text: 'Complete 3 habits before noon', xpBonus: 60 },
  { id: 'habit_body', text: 'Complete a Body habit', xpBonus: 40 },
  { id: 'habit_mind', text: 'Complete a Mind habit', xpBonus: 40 },
  { id: 'habit_career', text: 'Complete a Career habit', xpBonus: 40 },
  { id: 'quest_main', text: 'Finish a medium goal', xpBonus: 100 },
  { id: 'create_item', text: 'Create a new habit or goal', xpBonus: 35 },
  { id: 'four_habits', text: 'Complete 4 habits today', xpBonus: 70 },
  { id: 'habit_finance', text: 'Complete a Finance habit', xpBonus: 45 },
  { id: 'habit_social', text: 'Complete a Social habit', xpBonus: 45 },
  { id: 'habit_creative', text: 'Complete a Creative habit', xpBonus: 45 },
  { id: 'quest_epic', text: 'Finish a large goal', xpBonus: 120 },
  { id: 'before_eight', text: 'Complete a habit before 8am', xpBonus: 55 },
];

function generateDailyChallenge(date) {
  const seed = parseInt(date.replace(/-/g, ''), 10);
  return { date, ...DAILY_CHALLENGES[seed % DAILY_CHALLENGES.length], completed: false };
}

const CUSTOMS = [
  { id: 'custom_color', name: 'Custom Accent', desc: 'Set your own accent color (free)', price: 0, type: 'color' },
  { id: 'avatar_glow', name: 'Avatar Glow', desc: 'Pulsing glow ring on your avatar', price: 150, type: 'cosmetic' },
  { id: 'rainbow_xpbar', name: 'Rainbow XP Bar', desc: 'Animated rainbow XP bar', price: 200, type: 'cosmetic' },
  { id: 'bold_stats', name: 'Bold Stats', desc: 'Thicker, brighter stat bars', price: 100, type: 'cosmetic' },
];

// ─── SETUP & INITIALIZATION ──────────────────────────────────────────────────
// Setup stays short, honest about progress, and gives the user a real first
// artifact: their guide, presentation, rhythm, and first action.
const SETUP_STEPS = 7;
let setupStep = 0;
let selectedCls = 'Builder';
let setupFocus = 'career';
let setupFocusTouched = false;
let setupMode = 'adventure';
let setupPresentation = 'masculine';
let setupTutorId = 'david';
let setupTutorTouched = false;
let setupPurpose = 'consistency';
let setupSchedule = 'morning';
let returningLogin = false;
let setupInertSnapshot = [];
let setupPreviousFocus = null;

function focusVisibleAppSurface(preferred) {
  if (preferred?.isConnected && !preferred.inert && preferred.offsetParent !== null
    && typeof preferred.focus === 'function') {
    preferred.focus();
    return;
  }
  const fallback = document.querySelector('.nav-btn.active:not([disabled])')
    || document.querySelector('.page.active h1, .page.active h2, .page.active [tabindex="-1"]');
  if (fallback && typeof fallback.focus === 'function') fallback.focus();
}

function setSetupBackgroundInert(enabled) {
  const setup = document.getElementById('setup');
  if (!setup) return;
  if (enabled) {
    if (setupInertSnapshot.length) return;
    setupPreviousFocus = document.activeElement;
    setupInertSnapshot = [...document.body.children]
      .filter(element => element !== setup && element.tagName !== 'SCRIPT')
      .map(element => ({
        element,
        inert: !!element.inert,
        ariaHidden: element.getAttribute('aria-hidden'),
      }));
    setupInertSnapshot.forEach(item => {
      item.element.inert = true;
      item.element.setAttribute('aria-hidden', 'true');
    });
    return;
  }
  setupInertSnapshot.forEach(item => {
    item.element.inert = item.inert;
    if (item.ariaHidden === null) item.element.removeAttribute('aria-hidden');
    else item.element.setAttribute('aria-hidden', item.ariaHidden);
  });
  setupInertSnapshot = [];
  const previous = setupPreviousFocus;
  setupPreviousFocus = null;
  focusVisibleAppSurface(previous);
}

function handleSetupKeydown(event) {
  const setup = document.getElementById('setup');
  if (!setup || setup.style.display === 'none' || tutorialIsOpen || event.key !== 'Tab') return;
  const focusable = [...setup.querySelectorAll('button:not(:disabled),input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[href],[tabindex]:not([tabindex="-1"])')]
    .filter(element => element.offsetParent !== null);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!focusable.includes(document.activeElement)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  } else if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

document.addEventListener('keydown', handleSetupKeydown);
const CLS_FOCUS_DEFAULT = {
  Builder: 'career', Creator: 'creative', Athlete: 'body',
  Scholar: 'mind', Entrepreneur: 'finance', Wildcard: '',
};

document.querySelectorAll('#purpose-options .cls-option').forEach((el) => {
  el.addEventListener('click', () => {
    document.querySelectorAll('#purpose-options .cls-option').forEach(option => {
      option.classList.remove('selected');
      option.setAttribute('aria-pressed', 'false');
    });
    el.classList.add('selected');
    el.setAttribute('aria-pressed', 'true');
    setupPurpose = el.dataset.purpose;
    if (document.getElementById('setup-habits')?.dataset.built) buildSetupHabits();
    saveOnboardingDraft();
  });
});

document.querySelectorAll('#schedule-options .setup-chip').forEach((el) => {
  el.addEventListener('click', () => {
    document.querySelectorAll('#schedule-options .setup-chip').forEach(option => {
      option.classList.remove('selected');
      option.setAttribute('aria-pressed', 'false');
    });
    el.classList.add('selected');
    el.setAttribute('aria-pressed', 'true');
    setupSchedule = el.dataset.schedule;
    saveOnboardingDraft();
  });
});

const setupClassSelect = document.getElementById('setup-class');
if (setupClassSelect) {
  setupClassSelect.addEventListener('change', () => {
    selectedCls = setupClassSelect.value;
    applySetupFocusDefault();
    if (document.getElementById('setup-habits')?.dataset.built) buildSetupHabits();
    saveOnboardingDraft();
  });
}

document.querySelectorAll('#focus-options .setup-chip').forEach((el) => {
  el.addEventListener('click', () => {
    document.querySelectorAll('#focus-options .setup-chip').forEach((x) => {
      x.classList.remove('selected');
      x.setAttribute('aria-pressed', 'false');
    });
    el.classList.add('selected');
    el.setAttribute('aria-pressed', 'true');
    setupFocus = el.dataset.focus;
    setupFocusTouched = true;
    saveOnboardingDraft();
  });
});

function applySetupFocusDefault() {
  if (setupFocusTouched) return;
  setupFocus = CLS_FOCUS_DEFAULT[selectedCls] !== undefined ? CLS_FOCUS_DEFAULT[selectedCls] : '';
  document.querySelectorAll('#focus-options .setup-chip').forEach((x) => {
    const selected = x.dataset.focus === setupFocus;
    x.classList.toggle('selected', selected);
    x.setAttribute('aria-pressed', String(selected));
  });
}
applySetupFocusDefault();

function selectSetupPresentation(presentation) {
  setupPresentation = presentation === 'feminine' ? 'feminine' : 'masculine';
  document.querySelectorAll('#setup-avatar-options .avatar-style-option').forEach(option => {
    const selected = option.dataset.presentation === setupPresentation;
    option.classList.toggle('selected', selected);
    option.setAttribute('aria-pressed', String(selected));
  });
  if (!setupTutorTouched) selectSetupTutor(setupPresentation === 'feminine' ? 'eva' : 'david', false);
  saveOnboardingDraft();
}

function selectSetupTutor(tutorId, markTouched = true) {
  setupTutorId = TUTORS[tutorId] ? tutorId : 'david';
  if (markTouched) setupTutorTouched = true;
  document.querySelectorAll('#setup-tutor-options .setup-tutor-option').forEach(option => {
    const selected = option.dataset.tutor === setupTutorId;
    option.classList.toggle('selected', selected);
    option.setAttribute('aria-pressed', String(selected));
  });
  saveOnboardingDraft();
}

const setupNameInput = document.getElementById('setup-name');
if (setupNameInput) {
  setupNameInput.addEventListener('input', saveOnboardingDraft);
  setupNameInput.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      setupNext();
    }
  });
}

const setupOwnHabitInput = document.getElementById('setup-own-habit');
if (setupOwnHabitInput) setupOwnHabitInput.addEventListener('input', saveOnboardingDraft);

const settingsNameInput = document.getElementById('set-name');
if (settingsNameInput) {
  settingsNameInput.addEventListener('input', () => {
    settingsNameInput.dataset.dirty = 'true';
  });
}

function selectSetupMode(mode) {
  setupMode = mode === 'focus' ? 'focus' : 'adventure';
  const adventure = document.getElementById('setup-mode-adventure');
  const focus = document.getElementById('setup-mode-focus');
  if (adventure) {
    adventure.classList.toggle('selected', setupMode === 'adventure');
    adventure.setAttribute('aria-pressed', String(setupMode === 'adventure'));
  }
  if (focus) {
    focus.classList.toggle('selected', setupMode === 'focus');
    focus.setAttribute('aria-pressed', String(setupMode === 'focus'));
  }
  // Live preview so the choice feels real before the app even starts
  const r = document.documentElement;
  if (setupMode === 'focus') {
    document.body.classList.add('minimal-mode');
    document.body.setAttribute('data-minimal-theme', minimalThemeId());
    Object.entries(minimalThemeVars()).forEach(([k, v]) => r.style.setProperty(k, v));
  } else {
    document.body.classList.remove('minimal-mode');
    document.body.removeAttribute('data-minimal-theme');
    Object.keys(minimalThemeVars()).forEach(k => r.style.removeProperty(k));
  }
  saveOnboardingDraft();
}

function buildSetupHabits(explicitSelection) {
  const el = document.getElementById('setup-habits');
  if (!el) return;
  const suggestedByClass = {
    Builder: ['h1', 'h3'], Creator: ['h1', 'h6'], Athlete: ['h1', 'h2'],
    Scholar: ['h1', 'h4'], Entrepreneur: ['h1', 'h3'], Wildcard: ['h1', 'h2'],
  };
  const suggestedByPurpose = {
    consistency: ['h1', 'h2'], focus: ['h3', 'h4'], goals: ['h3', 'h6'], balance: ['h1', 'h2'],
  };
  const classSuggested = suggestedByClass[selectedCls] || suggestedByClass.Builder;
  const suggested = [...new Set([...(suggestedByPurpose[setupPurpose] || []), ...classSuggested])].slice(0, 2);
  const previous = explicitSelection instanceof Set
    ? explicitSelection
    : new Set([...el.querySelectorAll('input[data-hid]:checked')].map(input => input.dataset.hid));
  const visibleSelection = suggested.filter(id => previous.has(id));
  const selectedIds = new Set(visibleSelection.length ? visibleSelection : [suggested[0]]);
  const habitsById = new Map(defaultState().habits.map(habit => [habit.id, habit]));
  el.dataset.built = '1';
  el.innerHTML = suggested.map(id => habitsById.get(id)).filter(Boolean).map(h => `
    <label class="setup-habit-row">
      <span style="display:flex;align-items:center;gap:9px;font-size:12px;color:var(--text)">
        <input type="checkbox" ${selectedIds.has(h.id) ? 'checked' : ''} data-hid="${h.id}"> ${escapeHtml(h.name)}
      </span>
      <span class="game-only" style="font-size:11px;color:var(--purple)">+${h.xp} XP</span>
    </label>`).join('');
  el.querySelectorAll('input[data-hid]').forEach(input => input.addEventListener('change', saveOnboardingDraft));
}

function saveOnboardingDraft() {
  const habitList = document.getElementById('setup-habits');
  const habitIds = habitList?.dataset.built
    ? [...habitList.querySelectorAll('input[data-hid]:checked')].map(input => input.dataset.hid)
    : [];
  const draft = {
    step: Math.min(setupStep, 5), purpose: setupPurpose, schedule: setupSchedule,
    name: sanitizeText(document.getElementById('setup-name')?.value, 48), cls: selectedCls,
    presentation: setupPresentation, tutorId: setupTutorId, tutorTouched: setupTutorTouched,
    focus: setupFocus, focusTouched: setupFocusTouched, mode: setupMode,
    habitIds, ownHabit: sanitizeText(document.getElementById('setup-own-habit')?.value, 100),
  };
  localStorage.setItem(ONBOARDING_DRAFT_KEY, JSON.stringify(draft));
}

function restoreOnboardingDraft() {
  let draft;
  try { draft = JSON.parse(localStorage.getItem(ONBOARDING_DRAFT_KEY) || 'null'); } catch { return false; }
  if (!draft || typeof draft !== 'object') return false;
  setupStep = Math.round(clampNumber(draft.step, 0, 5, 0));
  setupPurpose = ['consistency', 'focus', 'goals', 'balance'].includes(draft.purpose) ? draft.purpose : 'consistency';
  setupSchedule = ['morning', 'workday', 'evening', 'flexible'].includes(draft.schedule) ? draft.schedule : 'morning';
  selectedCls = ['Builder', 'Creator', 'Athlete', 'Scholar', 'Entrepreneur', 'Wildcard'].includes(draft.cls) ? draft.cls : 'Builder';
  setupPresentation = draft.presentation === 'feminine' ? 'feminine' : 'masculine';
  setupTutorId = TUTORS[draft.tutorId] ? draft.tutorId : (setupPresentation === 'feminine' ? 'eva' : 'david');
  setupTutorTouched = !!draft.tutorTouched;
  setupFocus = ['body', 'mind', 'career', 'finance', 'social', 'creative', ''].includes(draft.focus) ? draft.focus : 'career';
  setupFocusTouched = !!draft.focusTouched;
  setupMode = draft.mode === 'focus' ? 'focus' : 'adventure';
  const nameInput = document.getElementById('setup-name');
  if (nameInput) nameInput.value = sanitizeText(draft.name, 48);
  document.querySelectorAll('#purpose-options .cls-option').forEach(option => {
    const selected = option.dataset.purpose === setupPurpose;
    option.classList.toggle('selected', selected);
    option.setAttribute('aria-pressed', String(selected));
  });
  document.querySelectorAll('#schedule-options .setup-chip').forEach(option => {
    const selected = option.dataset.schedule === setupSchedule;
    option.classList.toggle('selected', selected);
    option.setAttribute('aria-pressed', String(selected));
  });
  if (setupClassSelect) setupClassSelect.value = selectedCls;
  selectSetupPresentation(setupPresentation);
  selectSetupTutor(setupTutorId, setupTutorTouched);
  document.querySelectorAll('#focus-options .setup-chip').forEach(option => {
    const selected = option.dataset.focus === setupFocus;
    option.classList.toggle('selected', selected);
    option.setAttribute('aria-pressed', String(selected));
  });
  selectSetupMode(setupMode);
  if (setupStep >= 5) {
    const selectedIds = new Set(Array.isArray(draft.habitIds) ? draft.habitIds : []);
    buildSetupHabits(selectedIds);
    const ownHabit = document.getElementById('setup-own-habit');
    if (ownHabit) ownHabit.value = sanitizeText(draft.ownHabit, 100);
  }
  saveOnboardingDraft();
  return true;
}

function renderSetupStep() {
  setSetupBackgroundInert(true);
  document.querySelectorAll('.setup-step').forEach(el => {
    el.style.display = +el.dataset.step === setupStep ? 'block' : 'none';
  });
  const editableSteps = SETUP_STEPS - 1;
  const pct = setupStep === SETUP_STEPS - 1 ? 100 : Math.round(((setupStep + 1) / editableSteps) * 100);
  const bar = document.getElementById('setup-bar');
  const progress = document.getElementById('setup-progress');
  const label = document.getElementById('setup-bar-label');
  if (bar) bar.style.width = pct + '%';
  if (progress) progress.setAttribute('aria-valuenow', String(Math.min(setupStep + 1, editableSteps)));
  if (label) label.textContent = setupStep === SETUP_STEPS - 1
    ? 'SETUP COMPLETE · READY TO START'
    : `STEP ${setupStep + 1} OF ${editableSteps}`;
  const back = document.getElementById('setup-back');
  const next = document.getElementById('setup-next');
  if (back) back.style.display = setupStep > 0 && !returningLogin ? 'inline-block' : 'none';
  if (next) {
    next.style.display = setupStep === SETUP_STEPS - 1 ? 'none' : 'block';
    next.textContent = setupStep === SETUP_STEPS - 2 ? 'FINISH SETUP →' : 'CONTINUE →';
  }
  if (setupStep === 5) buildSetupHabits();
  if (setupStep === 1) {
    const input = document.getElementById('setup-name');
    if (input) requestAnimationFrame(() => input.focus());
  } else {
    const activeStep = document.querySelector(`.setup-step[data-step="${setupStep}"]`);
    const heading = activeStep?.querySelector('.setup-title');
    if (heading) requestAnimationFrame(() => heading.focus());
  }
  if (setupStep === 6) {
    if (!returningLogin) prepareSetupState();
    renderSetupSummary();
    setAuthMessage(authConfigured
      ? 'You can connect Google later in Settings. Your Google password is never shared with Kairo.'
      : 'Cloud backup is unavailable right now. Local mode is ready to use.', false);
  }
}

function setupNext() {
  saveOnboardingDraft();
  if (setupStep < SETUP_STEPS - 1) { setupStep++; renderSetupStep(); }
}

function setupBack() {
  if (setupStep > 0) {
    if (setupStep === SETUP_STEPS - 1 && !returningLogin && S) {
      S.setupDone = false;
      save();
    }
    setupStep--;
    renderSetupStep();
  }
}

function prepareSetupState() {
  const name = sanitizeText(document.getElementById('setup-name').value, 48) || 'Player';
  S = defaultState(name, selectedCls);
  S.character = defaultCharacter(setupPresentation);
  S.quests = [];
  S.focusArea = setupFocus || '';
  S.experienceMode = setupMode;
  S.displayMode = setupMode === 'focus' ? 'minimal' : 'cyber';
  S.onboarding = { purpose: setupPurpose, schedule: setupSchedule, completedAt: new Date().toISOString() };
  S.tutorial = makeTutorialState(setupTutorId, true);
  const habitList = document.getElementById('setup-habits');
  if (habitList && habitList.dataset.built) {
    const kept = [...habitList.querySelectorAll('input[data-hid]:checked')].map(i => i.dataset.hid);
    S.habits = S.habits.filter(h => kept.includes(h.id));
  }
  const cueBySchedule = {
    morning: 'After I start my morning', workday: 'When I begin work or study',
    evening: 'Before I finish the day', flexible: 'When I open Kairo',
  };
  S.habits.forEach(habit => { if (!habit.cue) habit.cue = cueBySchedule[setupSchedule]; });
  const ownHabit = sanitizeText(document.getElementById('setup-own-habit')?.value, 100);
  if (ownHabit) {
    S.habits.push({ id: nanoid(), name: ownHabit, cue: cueBySchedule[setupSchedule], area: setupFocus || 'mind', rarity: 'C', xp: 15, penalty: 0, pStat: 'focus', dates: [], active: true, createdAt: today() });
  }
  S.xp = 150;
  S.totalXp = 150;
  S.setupDone = true;
  save();
}

function renderSetupSummary() {
  const summary = document.getElementById('setup-summary');
  if (!summary) return;
  const purposeLabels = { consistency: 'Build consistency', focus: 'Focus better', goals: 'Finish goals', balance: 'Create balance' };
  const scheduleLabels = { morning: 'Morning', workday: 'Work or study', evening: 'Evening', flexible: 'Flexible' };
  const title = document.getElementById('setup-final-title');
  const copy = document.getElementById('setup-final-copy');
  if (returningLogin) {
    if (title) title.textContent = 'Continue with Kairo';
    if (copy) copy.textContent = 'Use this device locally, or connect Google to restore and sync an account.';
    summary.innerHTML = '<div class="setup-summary-item" style="grid-column:1/-1"><div class="setup-summary-label">LOCAL-FIRST</div><div class="setup-summary-value">An account is optional. Your local workspace works without cloud access.</div></div>';
    return;
  }
  if (title) title.textContent = 'Your Kairo is ready';
  if (copy) copy.textContent = `${TUTORS[setupTutorId].name} will give you a one-minute tour as soon as you continue.`;
  const firstAction = S?.habits?.[0]?.name || 'Create your first action';
  summary.innerHTML = `
    <div class="setup-summary-item"><div class="setup-summary-label">DIRECTION</div><div class="setup-summary-value">${escapeHtml(purposeLabels[setupPurpose] || setupPurpose)}</div></div>
    <div class="setup-summary-item"><div class="setup-summary-label">GUIDE</div><div class="setup-summary-value">${escapeHtml(TUTORS[setupTutorId].name)}</div></div>
    <div class="setup-summary-item"><div class="setup-summary-label">VIEW & RHYTHM</div><div class="setup-summary-value">${setupMode === 'focus' ? 'Minimalist' : 'Adventure'} · ${escapeHtml(scheduleLabels[setupSchedule] || setupSchedule)}</div></div>
    <div class="setup-summary-item"><div class="setup-summary-label">FIRST ACTION</div><div class="setup-summary-value">${escapeHtml(firstAction)}</div></div>`;
}

function setAuthMessage(message, isError = false) {
  const el = document.getElementById('setup-auth-message');
  if (!el) return;
  el.textContent = message;
  el.style.color = isError ? 'var(--red)' : 'var(--muted)';
}

function continueAsGuest() {
  currentAuthUser = null;
  handledAuthUserId = '';
  tutorialAutoStartUser = '';
  returningLogin = false;
  setActiveStorageUser(null);
  localStorage.removeItem(ACTIVE_ACCOUNT_KEY);
  localStorage.removeItem('kairo_has_account');
  if (!S?.setupDone) prepareSetupState();
  S.setupDone = true;
  save();
  localStorage.removeItem(ONBOARDING_DRAFT_KEY);
  localStorage.removeItem('kairo_onboarding_draft_v1');
  document.getElementById('setup').style.display = 'none';
  setSetupBackgroundInert(false);
  initApp();
  toast('Local profile ready. Connect Google anytime from Settings.', 'lvl');
}

async function beginGoogleSignIn() {
  const buttons = [document.getElementById('google-signin-btn'), document.getElementById('account-sync-btn')].filter(Boolean);
  const setupVisible = getComputedStyle(document.getElementById('setup')).display !== 'none';
  const report = (message, isError = false) => {
    if (setupVisible) setAuthMessage(message, isError);
    else toast(message, isError ? 'ach' : 'xp');
  };
  if (!window.electron?.signInWithGoogle) {
    report('Google Backup & Sync is not available in this build.', true);
    return;
  }
  if (!authConfigured) {
    report('Cloud backup is unavailable. Your local data is still safe on this device.', true);
    return;
  }
  buttons.forEach(button => { button.disabled = true; });
  report('Opening Google in your browser… Return here after you approve access.');
  const result = await window.electron.signInWithGoogle();
  if (!result?.success) {
    buttons.forEach(button => { button.disabled = false; });
    report(result?.error || 'Could not start Google sign-in.', true);
  }
}

let migrationChoiceResolver = null;

function migrationStateSummary(state) {
  const name = sanitizeText(state?.name, 48) || 'Kairo profile';
  const habits = Array.isArray(state?.habits) ? state.habits.length : 0;
  const goals = Array.isArray(state?.quests) ? state.quests.length : 0;
  const updated = Date.parse(state?.updatedAt || '') ? new Date(state.updatedAt).toLocaleString() : 'unknown time';
  return `${name} · ${habits} habits · ${goals} goals · ${updated}`;
}

function requestMigrationChoice(deviceState, cloudState) {
  const modal = document.getElementById('migration-choice-modal');
  document.getElementById('migration-device-summary').textContent = migrationStateSummary(deviceState);
  document.getElementById('migration-cloud-summary').textContent = migrationStateSummary(cloudState);
  const setup = document.getElementById('setup');
  if (getComputedStyle(setup).display !== 'none') {
    setup.style.display = 'none';
    setSetupBackgroundInert(false);
  }
  modal.classList.add('open');
  setTimeout(() => document.getElementById('migration-use-device')?.focus(), 0);
  return new Promise(resolve => { migrationChoiceResolver = resolve; });
}

function resolveMigrationChoice(choice) {
  if (!migrationChoiceResolver || !['device', 'cloud', 'cancel'].includes(choice)) return;
  const resolve = migrationChoiceResolver;
  migrationChoiceResolver = null;
  document.getElementById('migration-choice-modal')?.classList.remove('open');
  resolve(choice);
}

async function createRecoverySnapshot(label, state, userId = '') {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return null;
  const payload = {
    label: sanitizeText(label, 48) || 'snapshot',
    createdAt: new Date().toISOString(),
    userId: String(userId || ''),
    state: cloneState(state),
  };
  if (window.electron?.saveMigrationSnapshot) {
    const result = await window.electron.saveMigrationSnapshot(payload);
    if (!result?.success) throw new Error(result?.error || 'Could not create recovery snapshot');
    return { ...result.snapshot, storage: 'disk' };
  }
  const id = MIGRATION_SNAPSHOT_PREFIX + Date.now() + ':' + Math.random().toString(36).slice(2, 9);
  try {
    localStorage.setItem(id, JSON.stringify(payload));
    return { id, label: payload.label, createdAt: payload.createdAt, userId: payload.userId, storage: 'browser' };
  } catch {
    throw new Error('Could not create local recovery snapshot');
  }
}

function localRecoverySnapshots() {
  const snapshots = [];
  for (let index = 0; index < localStorage.length; index++) {
    const id = localStorage.key(index);
    if (!id?.startsWith(MIGRATION_SNAPSHOT_PREFIX)) continue;
    try {
      const snapshot = JSON.parse(localStorage.getItem(id));
      snapshots.push({ id, label: snapshot.label || 'snapshot', createdAt: snapshot.createdAt || '', userId: snapshot.userId || '', storage: 'browser' });
    } catch {}
  }
  return snapshots;
}

function activeSnapshotOwner() {
  return currentAuthUser?.id || 'guest';
}

function snapshotOwner(snapshot) {
  return String(snapshot?.userId || 'guest');
}

function profileOperationMatches(expectedUserId, expectedStorageKey, expectedGeneration) {
  return !migrationInProgress
    && !accountDeletionInProgress
    && (currentAuthUser?.id || null) === expectedUserId
    && activeStorageKey === expectedStorageKey
    && authTransitionGeneration === expectedGeneration;
}

async function listRecoverySnapshots(expectedOwner = activeSnapshotOwner()) {
  let snapshots = localRecoverySnapshots();
  if (window.electron?.listMigrationSnapshots) {
    try {
      const result = await window.electron.listMigrationSnapshots(expectedOwner);
      if (result?.success) snapshots = [...result.snapshots.map(snapshot => ({ ...snapshot, storage: 'disk' })), ...snapshots];
    } catch {}
  }
  return snapshots
    .filter(snapshot => snapshotOwner(snapshot) === expectedOwner)
    .sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''));
}

async function loadRecoverySnapshot(id, storage, expectedOwner) {
  if (storage === 'disk' && window.electron?.loadMigrationSnapshot) {
    const result = await window.electron.loadMigrationSnapshot(id, expectedOwner);
    if (!result?.success) throw new Error(result?.error || 'Could not load snapshot');
    return result.snapshot;
  }
  const snapshot = JSON.parse(localStorage.getItem(id) || 'null');
  if (!snapshot?.state) throw new Error('Snapshot is missing');
  return snapshot;
}

function recoveryLabel(label) {
  const labels = {
    'device-before-account-migration': 'Device before account choice',
    'cloud-before-account-migration': 'Cloud before account choice',
    'account-local-before-guest-import': 'Account local before guest import',
    'account-local-before-resume-choice': 'Device account data before cloud reconciliation',
    'cloud-before-resume-choice': 'Cloud account data before device reconciliation',
    'current-before-snapshot-restore': 'Current data before restore',
  };
  return labels[label] || String(label || 'Recovery snapshot').replace(/-/g, ' ');
}

async function renderMigrationSnapshots() {
  const container = document.getElementById('migration-snapshots');
  if (!container) return;
  const expectedOwner = activeSnapshotOwner();
  const snapshots = (await listRecoverySnapshots(expectedOwner)).slice(0, 8);
  if (activeSnapshotOwner() !== expectedOwner) return;
  if (!snapshots.length) {
    container.innerHTML = '';
    return;
  }
  container.innerHTML = '<div class="card-label" style="margin-bottom:8px">MIGRATION RECOVERY</div>' + snapshots.map(snapshot => `
    <div style="display:flex;align-items:center;gap:8px;padding:8px 0;border-top:1px solid var(--border2)">
      <div style="flex:1;min-width:0"><div style="font-size:10px;color:var(--text)">${escapeHtml(recoveryLabel(snapshot.label))}</div><div style="font-size:9px;color:var(--dim);margin-top:2px">${escapeHtml(new Date(snapshot.createdAt).toLocaleString())}</div></div>
      <button type="button" class="btn btn-ghost" style="font-size:9px" onclick="restoreMigrationSnapshot('${escapeHtml(snapshot.id)}','${snapshot.storage}')">RESTORE</button>
    </div>`).join('');
}

async function restoreMigrationSnapshot(id, storage) {
  if (migrationInProgress || accountDeletionInProgress) {
    toast('Finish the current account operation before restoring a snapshot.', 'ach');
    return;
  }
  if (!confirm('Restore this snapshot to the active profile? Current data will be backed up first.')) return;
  const expectedUserId = currentAuthUser?.id || null;
  const expectedOwner = expectedUserId || 'guest';
  const expectedStorageKey = activeStorageKey;
  const expectedGeneration = authTransitionGeneration;
  const previous = cloneState(S);
  try {
    const snapshot = await loadRecoverySnapshot(id, storage, expectedOwner);
    if (!profileOperationMatches(expectedUserId, expectedStorageKey, expectedGeneration)) throw authTransitionStaleError();
    if (snapshotOwner(snapshot) !== expectedOwner) throw new Error('This snapshot belongs to another profile');
    await createRecoverySnapshot('current-before-snapshot-restore', previous, expectedOwner);
    if (!profileOperationMatches(expectedUserId, expectedStorageKey, expectedGeneration)) throw authTransitionStaleError();
    S = cloneState(snapshot.state);
    normalizeStateInPlace();
    save();
    if (expectedUserId && window.electron?.cloudSave) {
      const result = await window.electron.cloudSave(S, expectedUserId);
      if (!profileOperationMatches(expectedUserId, expectedStorageKey, expectedGeneration)) throw authTransitionStaleError();
      if (!result?.success) toast('Restored locally, but cloud backup failed. The recovery snapshot remains available.', 'ach');
    }
    renderAll();
    toast('Recovery snapshot restored', 'lvl');
  } catch (error) {
    if (profileOperationMatches(expectedUserId, expectedStorageKey, expectedGeneration)) S = previous;
    if (error?.code !== 'AUTH_TRANSITION_STALE') toast('Could not restore snapshot: ' + error.message, 'ach');
  }
}

async function readAccountLocalState(userId) {
  const browserState = loadStateFromStorageKey(userStorageKey(userId));
  let diskState = null;
  if (window.electron?.loadData) {
    try {
      const result = await window.electron.loadData(userId);
      if (result?.success && result.data) diskState = result.data;
    } catch {}
  }
  return { state: diskState || browserState, diskState, browserState };
}

function authTransitionStaleError() {
  const error = new Error('Authentication changed during data setup');
  error.code = 'AUTH_TRANSITION_STALE';
  return error;
}

function assertAuthTransition(generation, expectedUserId) {
  if (generation !== authTransitionGeneration || currentAuthUser?.id !== expectedUserId) {
    throw authTransitionStaleError();
  }
}

// Cleanup flows (sign out, delete account, reset) span several awaits. Capture
// the auth identity up front, then refuse to run any destructive step if a
// different account signed in while we were waiting — otherwise account B's
// markers, storage key, or UI get wiped by account A's cleanup.
function captureAuthContext() {
  return {
    userId: currentAuthUser?.id || null,
    storageKey: activeStorageKey,
    generation: authTransitionGeneration,
  };
}

function authContextChanged(context) {
  return authTransitionGeneration !== context.generation
    || (currentAuthUser?.id || null) !== context.userId
    || activeStorageKey !== context.storageKey;
}

function stateSignatureIgnoringUpdatedAt(state) {
  const comparable = cloneState(state) || {};
  delete comparable.updatedAt;
  return JSON.stringify(comparable);
}

function restoreGuestAfterAuthTransition(guestState, expectedUserId) {
  if (currentAuthUser?.id === expectedUserId) currentAuthUser = null;
  if (handledAuthUserId === expectedUserId) handledAuthUserId = '';
  setActiveStorageUser(null);
  localStorage.removeItem(ACTIVE_ACCOUNT_KEY);
  localStorage.removeItem('kairo_has_account');
  S = guestState || loadStateFromStorageKey(PENDING_KEY) || defaultState();
  normalizeStateInPlace();
  if (S.setupDone) {
    document.getElementById('setup').style.display = 'none';
    setSetupBackgroundInert(false);
    initApp();
  }
}

async function enqueueAuthenticatedTransition(user, runner) {
  const expectedUserId = user?.id;
  if (!expectedUserId) return { activated: false };
  if (activeAuthTransitionPromise && activeAuthTransitionUserId === expectedUserId) {
    return activeAuthTransitionPromise;
  }

  const previousTransition = activeAuthTransitionPromise;
  const generation = ++authTransitionGeneration;
  if (previousTransition && migrationChoiceResolver) resolveMigrationChoice('cancel');
  migrationInProgress = true;

  let transitionResult = { activated: false, persistAfter: false };
  const transition = (async () => {
    if (previousTransition) {
      try { await previousTransition; } catch {}
    }
    if (generation !== authTransitionGeneration) return transitionResult;

    if (window.electron?.authStatus) {
      let status = null;
      try { status = await window.electron.authStatus(); } catch {}
      if (generation !== authTransitionGeneration) return transitionResult;
      if (status?.user?.id !== expectedUserId) {
        // The bridge has already moved again. Its matching auth event owns the
        // next transition; this stale request must not mutate the active view.
        return transitionResult;
      }
    }

    transitionResult = await runner(user, generation);
    return transitionResult;
  })();

  activeAuthTransitionPromise = transition;
  activeAuthTransitionUserId = expectedUserId;
  try {
    return await transition;
  } finally {
    if (activeAuthTransitionPromise === transition) {
      activeAuthTransitionPromise = null;
      activeAuthTransitionUserId = '';
      migrationInProgress = false;
      if (transitionResult.activated && transitionResult.persistAfter
          && handledAuthUserId === expectedUserId && currentAuthUser?.id === expectedUserId) {
        save();
      }
    }
  }
}

async function runAuthenticatedMigration(user, generation) {
  const expectedUserId = user.id;
  if (tutorialIsOpen) hideTutorialOverlay();
  tutorialAutoStartUser = '';
  const guestState = activeStorageKey === PENDING_KEY && S?.setupDone
    ? cloneState(S)
    : cloneState(loadStateFromStorageKey(PENDING_KEY));
  currentAuthUser = user;
  try {
    const accountLocal = await readAccountLocalState(expectedUserId);
    assertAuthTransition(generation, expectedUserId);
    let cloudState = null;
    if (window.electron?.cloudLoad) {
      const cloudResult = await window.electron.cloudLoad(expectedUserId);
      assertAuthTransition(generation, expectedUserId);
      if (cloudResult?.success) {
        cloudState = cloudResult.data ? cloneState(cloudResult.data) : null;
      } else {
        throw new Error('Could not safely read cloud data: ' + (cloudResult?.error || 'Unknown error'));
      }
    } else {
      throw new Error('Cloud backup is unavailable for this account');
    }
    const deviceState = guestState || cloneState(accountLocal.state);
    let choice = cloudState && deviceState ? '' : (cloudState ? 'cloud' : 'device');

    if (deviceState) {
      await createRecoverySnapshot('device-before-account-migration', deviceState, guestState ? 'guest' : expectedUserId);
      assertAuthTransition(generation, expectedUserId);
    }
    if (cloudState) {
      await createRecoverySnapshot('cloud-before-account-migration', cloudState, expectedUserId);
      assertAuthTransition(generation, expectedUserId);
    }
    if (accountLocal.state && guestState) {
      await createRecoverySnapshot('account-local-before-guest-import', accountLocal.state, expectedUserId);
      assertAuthTransition(generation, expectedUserId);
    }

    if (!choice) choice = await requestMigrationChoice(deviceState, cloudState);
    assertAuthTransition(generation, expectedUserId);
    if (choice === 'cancel') throw new Error('You cancelled the data choice');
    const selectedState = choice === 'cloud'
      ? cloudState
      : (deviceState || defaultState(user.name || 'Player'));

    assertAuthTransition(generation, expectedUserId);
    setActiveStorageUser(expectedUserId);
    S = cloneState(selectedState);
    S.setupDone = true;
    if (!S.name || S.name === 'Player') S.name = sanitizeText(user.name, 48) || 'Player';
    normalizeStateInPlace();
    // migrationInProgress keeps this save browser-local until the transition
    // has committed and the expected account is still current.
    save();

    let cloudSaveWarning = '';
    if (choice === 'device' && window.electron?.cloudSave) {
      const cloudSaveResult = await window.electron.cloudSave(S, expectedUserId);
      assertAuthTransition(generation, expectedUserId);
      if (!cloudSaveResult?.success) cloudSaveWarning = cloudSaveResult?.error || 'Unknown cloud error';
    }
    assertAuthTransition(generation, expectedUserId);
    localStorage.setItem('kairo_has_account', '1');
    localStorage.setItem(ACTIVE_ACCOUNT_KEY, expectedUserId);
    handledAuthUserId = expectedUserId;
    try { await window.electron?.completeAuthMigration?.(); } catch {}
    assertAuthTransition(generation, expectedUserId);
    localStorage.removeItem(ONBOARDING_DRAFT_KEY);
    localStorage.removeItem('kairo_onboarding_draft_v1');
    returningLogin = false;
    document.getElementById('setup').style.display = 'none';
    setSetupBackgroundInert(false);
    initApp();
    if (cloudSaveWarning) {
      toast('Signed in locally, but cloud backup failed: ' + cloudSaveWarning + '. Your guest profile and snapshots are safe.', 'ach');
    } else {
      toast(`Welcome${user.name ? `, ${user.name.split(' ')[0]}` : ''}. Backup & Sync is active.`, 'lvl');
    }
    return { activated: true, persistAfter: true };
  } catch (error) {
    let stale = error?.code === 'AUTH_TRANSITION_STALE' || generation !== authTransitionGeneration;
    if (!stale) {
      explicitSignOutInProgress = true;
      try {
        const signOutResult = await window.electron?.signOut?.(expectedUserId);
        if (signOutResult?.stale) stale = true;
      } catch (signOutError) {
        if (signOutError?.code === 'AUTH_TRANSITION_STALE') {
          stale = true;
        } else {
          console.warn('Could not finish cancelled account sign-in:', signOutError);
        }
      } finally {
        explicitSignOutInProgress = false;
      }
    }
    restoreGuestAfterAuthTransition(guestState, expectedUserId);
    if (!stale) toast('Backup & Sync was cancelled safely: ' + error.message, 'ach');
    return { activated: false, persistAfter: false };
  }
}

async function completeAuthenticatedSession(user) {
  if (!user?.id) return { activated: false };
  if (handledAuthUserId === user.id && currentAuthUser?.id === user.id) return { activated: true };
  return enqueueAuthenticatedTransition(user, runAuthenticatedMigration);
}

async function resumeAuthenticatedSession(user, accountBrowserState) {
  const expectedUserId = user.id;
  return enqueueAuthenticatedTransition(user, async (_user, generation) => {
    const guestState = cloneState(loadStateFromStorageKey(PENDING_KEY));
    currentAuthUser = user;
    try {
      const accountLocal = await readAccountLocalState(expectedUserId);
      assertAuthTransition(generation, expectedUserId);
      const localState = accountLocal.state || accountBrowserState;
      if (!localState) throw new Error('Account data is missing on this device');

      let cloudState = null;
      if (window.electron?.cloudLoad) {
        const cloudResult = await window.electron.cloudLoad(expectedUserId);
        assertAuthTransition(generation, expectedUserId);
        if (!cloudResult?.success) {
          throw new Error('Could not safely read cloud data: ' + (cloudResult?.error || 'Unknown error'));
        }
        cloudState = cloudResult.data ? cloneState(cloudResult.data) : null;
      } else {
        throw new Error('Cloud backup is unavailable for this account');
      }

      const localTime = Date.parse(localState.updatedAt || '') || 0;
      const cloudTime = Date.parse(cloudState?.updatedAt || '') || 0;
      const selectedState = cloudTime >= localTime && cloudState ? cloudState : localState;
      if (cloudState && stateSignatureIgnoringUpdatedAt(localState) !== stateSignatureIgnoringUpdatedAt(cloudState)) {
        await createRecoverySnapshot('account-local-before-resume-choice', localState, expectedUserId);
        assertAuthTransition(generation, expectedUserId);
        await createRecoverySnapshot('cloud-before-resume-choice', cloudState, expectedUserId);
        assertAuthTransition(generation, expectedUserId);
      }

      assertAuthTransition(generation, expectedUserId);
      setActiveStorageUser(expectedUserId);
      S = cloneState(selectedState);
      S.setupDone = true;
      normalizeStateInPlace();
      handledAuthUserId = expectedUserId;
      localStorage.setItem(ACTIVE_ACCOUNT_KEY, expectedUserId);
      localStorage.setItem('kairo_has_account', '1');
      initApp();

      return { activated: true, persistAfter: true };
    } catch (error) {
      let stale = error?.code === 'AUTH_TRANSITION_STALE' || generation !== authTransitionGeneration;
      if (!stale) {
        explicitSignOutInProgress = true;
        try {
          const signOutResult = await window.electron?.signOut?.(expectedUserId);
          if (signOutResult?.stale) stale = true;
        } catch (signOutError) {
          if (signOutError?.code === 'AUTH_TRANSITION_STALE') stale = true;
        } finally {
          explicitSignOutInProgress = false;
        }
      }
      restoreGuestAfterAuthTransition(guestState, expectedUserId);
      if (!stale) toast('Cloud could not be verified, so Kairo stayed in the guest profile to protect your account data: ' + error.message, 'ach');
      return { activated: false, persistAfter: false };
    }
  });
}

function restartOnboarding() {
  returningLogin = false;
  currentAuthUser = null;
  handledAuthUserId = '';
  setActiveStorageUser(null);
  localStorage.removeItem(PENDING_KEY);
  localStorage.removeItem(LEGACY_KEY);
  localStorage.removeItem(ONBOARDING_DRAFT_KEY);
  localStorage.removeItem('kairo_onboarding_draft_v1');
  localStorage.removeItem('kairo_has_account');
  localStorage.removeItem(ACTIVE_ACCOUNT_KEY);
  setupStep = 0;
  selectedCls = 'Builder';
  setupFocus = 'career';
  setupFocusTouched = false;
  setupMode = 'adventure';
  setupPresentation = 'masculine';
  setupTutorId = 'david';
  setupTutorTouched = false;
  setupPurpose = 'consistency';
  setupSchedule = 'morning';
  S = defaultState();
  const nameInput = document.getElementById('setup-name');
  if (nameInput) nameInput.value = '';
  document.querySelectorAll('#purpose-options .cls-option').forEach(option => {
    const selected = option.dataset.purpose === setupPurpose;
    option.classList.toggle('selected', selected);
    option.setAttribute('aria-pressed', String(selected));
  });
  document.querySelectorAll('#schedule-options .setup-chip').forEach(option => {
    const selected = option.dataset.schedule === setupSchedule;
    option.classList.toggle('selected', selected);
    option.setAttribute('aria-pressed', String(selected));
  });
  if (setupClassSelect) setupClassSelect.value = selectedCls;
  selectSetupPresentation(setupPresentation);
  selectSetupTutor(setupTutorId, false);
  document.querySelectorAll('#focus-options .setup-chip').forEach(option => {
    const selected = option.dataset.focus === setupFocus;
    option.classList.toggle('selected', selected);
    option.setAttribute('aria-pressed', String(selected));
  });
  const habitList = document.getElementById('setup-habits');
  if (habitList) { habitList.innerHTML = ''; delete habitList.dataset.built; }
  const ownHabit = document.getElementById('setup-own-habit');
  if (ownHabit) ownHabit.value = '';
  selectSetupMode('adventure');
  document.getElementById('setup').style.display = 'flex';
  renderSetupStep();
}

// ─── TUTOR & INTERACTIVE TUTORIAL ────────────────────────────────────────────
const TUTORIAL_STEPS = [
  {
    id: 'welcome', page: 'home', side: 'right',
    target: () => '',
    title: tutor => 'Hi, I’m ' + tutor.name + '.',
    copy: () => 'I’ll stay beside you while you learn Kairo. This tour takes about one minute.',
  },
  {
    id: 'identity', page: 'home', side: 'left',
    target: () => isFocusMode() ? '#min-hero' : '#game-profile-strip',
    title: () => isFocusMode() ? 'This is your calm daily view.' : 'This is your Kairo.',
    copy: () => isFocusMode()
      ? 'Minimalist keeps the day quiet and clear. Your Adventure progress remains safe in the background.'
      : 'Your character, level, and stats reflect real actions—not time spent staring at the app.',
  },
  {
    id: 'today', page: 'home', side: 'right',
    target: () => isFocusMode() ? '#focus-today-card' : 'section[aria-labelledby="today-plan-title"]',
    title: () => 'Start with today.',
    copy: () => 'Today’s Plan brings today’s habits and scheduled tasks together. Finish one, then choose the next.',
  },
  {
    id: 'plan', page: 'quests', side: 'left',
    prepare: () => setPlanTab(isFocusMode() ? 'goals' : 'week'),
    target: () => isFocusMode() ? '#plan-panel-goals' : '#planner-card',
    title: () => isFocusMode() ? 'Your goals live here.' : 'Plan the week once.',
    copy: () => isFocusMode()
      ? 'Break meaningful outcomes into finishable steps. Keep only what still matters.'
      : 'Place tasks on Monday through Sunday. The correct day automatically appears back on Home.',
  },
  {
    id: 'goal', page: 'quests', side: 'right',
    prepare: () => setPlanTab('goals'),
    target: () => '#plan-add-goal',
    title: () => 'Create a clear goal.',
    copy: () => 'Choose “Add Goal,” name the outcome, then add optional steps. Small and specific beats impressive and vague.',
  },
  {
    id: 'habit', page: 'skills', side: 'left',
    target: () => '#skills-add-habit',
    title: () => 'Make repetition easy.',
    copy: () => 'Habits are repeatable actions. Start small enough that doing it on a difficult day still feels possible.',
  },
  {
    id: 'mode', page: 'settings', side: 'right',
    target: () => '#page-settings .mode-options',
    title: () => 'Switch views, keep your data.',
    copy: () => 'Adventure and Minimalist share the same habits, goals, and history. Switch here anytime; nothing is deleted.',
  },
  {
    id: 'guide', page: 'coach', side: 'left',
    target: () => '#tutor-guide-panel',
    title: tutor => tutor.name + ' stays with you.',
    copy: () => 'Find your guide here or in Settings to replay this tour. Kairo suggests the next move; you choose the pace.',
  },
];

let tutorialIsOpen = false;
let tutorialStepIndex = 0;
let tutorialReviewMode = false;
let tutorialTarget = null;
let tutorialPreviousFocus = null;
let tutorialInertSnapshot = [];
let tutorialRenderToken = 0;
let tutorialAutoStartUser = '';
let tutorialResizeFrame = 0;
let tutorialStepBusy = false;

function ensureTutorialState() {
  if (!S.tutorial || typeof S.tutorial !== 'object') S.tutorial = makeTutorialState();
  if (!TUTORS[S.tutorial.tutorId]) S.tutorial.tutorId = S.character?.presentation === 'feminine' ? 'eva' : 'david';
  return S.tutorial;
}

function selectTutor(tutorId) {
  if (!TUTORS[tutorId]) return;
  ensureTutorialState().tutorId = tutorId;
  save();
  renderTutorSettings();
  renderTutorPanel();
  if (tutorialIsOpen) updateTutorialTutor();
  toast(TUTORS[tutorId].name + ' is now your guide', 'xp');
}

function renderTutorSettings() {
  if (!S) return;
  const state = ensureTutorialState();
  const tutor = selectedTutor();
  const portrait = document.getElementById('settings-tutor-portrait');
  const name = document.getElementById('settings-tutor-name');
  const copy = document.getElementById('settings-tutor-copy');
  const status = document.getElementById('settings-tutorial-status');
  const action = document.getElementById('settings-tutorial-replay');
  if (portrait) {
    portrait.src = tutor.asset;
    portrait.alt = tutor.name + ', your Kairo guide';
  }
  if (name) name.textContent = tutor.name;
  if (copy) copy.textContent = tutor.description;
  document.querySelectorAll('#settings-tutor-card .tutor-switch').forEach(button => {
    const selected = button.dataset.tutor === tutor.id;
    button.classList.toggle('selected', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
  const paused = state.completedVersion < TUTORIAL_VERSION
    && state.skippedVersion < TUTORIAL_VERSION && !!state.startedAt;
  if (status) status.textContent = state.completedVersion >= TUTORIAL_VERSION
    ? 'COMPLETED' : state.skippedVersion >= TUTORIAL_VERSION ? 'OPTIONAL' : paused ? 'PAUSED' : 'READY';
  if (action) action.textContent = state.completedVersion >= TUTORIAL_VERSION
    ? 'REPLAY TUTORIAL' : paused ? 'RESUME TUTORIAL' : 'START TUTORIAL';
}

function renderTutorPanel() {
  const panel = document.getElementById('tutor-guide-panel');
  if (!panel || !S) return;
  const state = ensureTutorialState();
  const tutor = selectedTutor();
  const status = state.completedVersion >= TUTORIAL_VERSION ? 'Tour completed'
    : state.skippedVersion >= TUTORIAL_VERSION ? 'Tour available anytime'
      : state.startedAt ? 'Tour paused' : 'Ready to guide you';
  const paused = state.completedVersion < TUTORIAL_VERSION
    && state.skippedVersion < TUTORIAL_VERSION && !!state.startedAt;
  panel.innerHTML =
    '<img src="' + tutor.asset + '" alt="' + tutor.name + ', your Kairo guide" draggable="false" />' +
    '<div><div class="card-label">YOUR TUTOR <span>' + escapeHtml(status.toUpperCase()) + '</span></div>' +
    '<div style="font-size:20px;font-weight:700;margin-bottom:5px">' + escapeHtml(tutor.name) + '</div>' +
    '<div style="font-size:9px;color:var(--blue);letter-spacing:.1em;margin-bottom:8px">' + escapeHtml(tutor.role.toUpperCase()) + '</div>' +
    '<div style="font-size:11px;color:var(--muted);line-height:1.65;max-width:58ch">' + escapeHtml(tutor.description) +
    ' Your tutor is separate from Adventure Coach buffs, so the guidance is identical in both modes.</div>' +
    '<div class="tutor-guide-actions"><button class="btn btn-primary" type="button" onclick="startTutorialFromSettings()">' +
    (state.completedVersion >= TUTORIAL_VERSION ? 'REPLAY TOUR' : paused ? 'RESUME TOUR' : 'START TOUR') +
    '</button><button class="btn btn-ghost" type="button" onclick="navigateTo(\'settings\')">CHANGE TUTOR</button></div></div>';
}

function updateTutorialTutor() {
  const tutor = selectedTutor();
  const image = document.getElementById('tutorial-coach-image');
  if (image) {
    image.src = tutor.asset;
    image.alt = tutor.name + ', your Kairo guide';
  }
}

function setTutorialBackgroundInert(enabled) {
  const overlay = document.getElementById('tutorial-overlay');
  if (enabled) {
    tutorialInertSnapshot = [...document.body.children]
      .filter(element => element !== overlay && element.tagName !== 'SCRIPT')
      .map(element => ({
        element,
        inert: !!element.inert,
        ariaHidden: element.getAttribute('aria-hidden'),
      }));
    tutorialInertSnapshot.forEach(item => {
      item.element.inert = true;
      item.element.setAttribute('aria-hidden', 'true');
    });
    return;
  }
  tutorialInertSnapshot.forEach(item => {
    item.element.inert = item.inert;
    if (item.ariaHidden === null) item.element.removeAttribute('aria-hidden');
    else item.element.setAttribute('aria-hidden', item.ariaHidden);
  });
  tutorialInertSnapshot = [];
}

function waitForTutorialLayout() {
  return Promise.resolve();
}

async function waitForTutorialNavigation(page) {
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const deadline = Date.now() + 1400;
  while (isTransitioning && Date.now() < deadline) await wait(25);
  if (currentTab !== page) navigateTo(page);
  while ((isTransitioning || currentTab !== page) && Date.now() < deadline) await wait(25);
  if (currentTab === page) setTab(page, document.querySelector('.nav-btn[data-page="' + page + '"]'));
  await waitForTutorialLayout();
}

function setTutorialControlsDisabled(disabled) {
  tutorialStepBusy = disabled;
  const overlay = document.getElementById('tutorial-overlay');
  if (overlay) overlay.setAttribute('aria-busy', String(disabled));
  ['tutorial-back', 'tutorial-skip', 'tutorial-next'].forEach(id => {
    const button = document.getElementById(id);
    if (button) button.disabled = disabled;
  });
}

function refreshTutorialSpotlight() {
  if (!tutorialIsOpen) return;
  const overlay = document.getElementById('tutorial-overlay');
  const spotlight = document.getElementById('tutorial-spotlight');
  const guide = document.getElementById('tutorial-guide');
  if (!overlay || !spotlight || !tutorialTarget || tutorialTarget.offsetParent === null) {
    overlay?.classList.add('no-target');
    if (spotlight) spotlight.hidden = true;
    return;
  }
  const rect = tutorialTarget.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2 || rect.bottom < 0 || rect.top > window.innerHeight) {
    overlay.classList.add('no-target');
    spotlight.hidden = true;
    return;
  }
  if (guide) {
    guide.classList.remove('guide-top');
    const initialGuideRect = guide.getBoundingClientRect();
    const overlapsBottomGuide = rect.left < initialGuideRect.right && rect.right > initialGuideRect.left
      && rect.top < initialGuideRect.bottom && rect.bottom > initialGuideRect.top;
    if (overlapsBottomGuide && rect.top > initialGuideRect.height + 24) guide.classList.add('guide-top');
  }
  const guideRect = guide?.getBoundingClientRect();
  const overlapsGuide = !!guideRect && rect.left < guideRect.right && rect.right > guideRect.left
    && rect.top < guideRect.bottom && rect.bottom > guideRect.top;
  const pad = 8;
  const left = Math.max(8, rect.left - pad);
  let top = Math.max(8, rect.top - pad);
  let bottom = Math.min(window.innerHeight - 8, rect.bottom + pad);
  if (overlapsGuide) {
    if (guide.classList.contains('guide-top')) top = Math.max(top, guideRect.bottom + 8);
    else bottom = Math.min(bottom, guideRect.top - 8);
  }
  const width = Math.min(window.innerWidth - left - 8, rect.width + pad * 2);
  const height = Math.max(0, bottom - top);
  if (height < 2) {
    overlay.classList.add('no-target');
    spotlight.hidden = true;
    return;
  }
  overlay.classList.remove('no-target');
  spotlight.hidden = false;
  Object.assign(spotlight.style, {
    left: left + 'px',
    top: top + 'px',
    width: Math.max(0, width) + 'px',
    height: Math.max(0, height) + 'px',
  });
}

function scheduleTutorialSpotlightRefresh() {
  if (!tutorialIsOpen || tutorialResizeFrame) return;
  tutorialResizeFrame = requestAnimationFrame(() => {
    tutorialResizeFrame = 0;
    refreshTutorialSpotlight();
  });
}

async function showTutorialStep(index) {
  if (!tutorialIsOpen) return;
  const token = ++tutorialRenderToken;
  tutorialStepIndex = Math.round(clampNumber(index, 0, TUTORIAL_STEPS.length - 1, 0));
  const step = TUTORIAL_STEPS[tutorialStepIndex];
  const tutor = selectedTutor();
  const guide = document.getElementById('tutorial-guide');
  const label = document.getElementById('tutorial-step-label');
  const title = document.getElementById('tutorial-title');
  const copy = document.getElementById('tutorial-copy');
  const back = document.getElementById('tutorial-back');
  const skip = document.getElementById('tutorial-skip');
  const next = document.getElementById('tutorial-next');
  const close = document.querySelector('#tutorial-overlay .tutorial-close');
  setTutorialControlsDisabled(true);
  if (guide) {
    guide.classList.toggle('side-left', step.side === 'left');
    guide.classList.toggle('side-right', step.side !== 'left');
  }
  if (label) label.textContent = 'STEP ' + (tutorialStepIndex + 1) + ' OF ' + TUTORIAL_STEPS.length;
  if (title) title.textContent = step.title(tutor);
  if (copy) copy.textContent = step.copy(tutor);
  if (back) back.style.visibility = tutorialStepIndex === 0 ? 'hidden' : 'visible';
  if (skip) skip.textContent = tutorialReviewMode ? 'EXIT TOUR' : 'SKIP';
  if (close) close.setAttribute('aria-label', tutorialReviewMode ? 'Close tutorial replay' : 'Pause tutorial');
  if (next) next.textContent = tutorialStepIndex === TUTORIAL_STEPS.length - 1 ? 'FINISH ✓' : 'NEXT →';
  if (title) title.focus();
  updateTutorialTutor();
  const state = ensureTutorialState();
  if (!tutorialReviewMode) {
    state.currentStep = tutorialStepIndex;
    state.startedAt = state.startedAt || new Date().toISOString();
    state.autoStart = false;
    save();
  }
  await waitForTutorialNavigation(step.page);
  if (!tutorialIsOpen || token !== tutorialRenderToken) return;
  if (step.prepare) step.prepare();
  renderTutorPanel();
  await waitForTutorialLayout();
  if (!tutorialIsOpen || token !== tutorialRenderToken) return;
  const selector = step.target ? step.target() : '';
  tutorialTarget = selector ? document.querySelector(selector) : null;
  if (tutorialTarget && tutorialStepIndex > 0) {
    try { tutorialTarget.scrollIntoView({ block: 'center', inline: 'nearest', behavior: reduceMotion() ? 'auto' : 'smooth' }); } catch {}
  }
  refreshTutorialSpotlight();
  setTutorialControlsDisabled(false);
}

function startTutorial(forceRestart = false) {
  if (!S?.setupDone) return;
  const overlay = document.getElementById('tutorial-overlay');
  if (!overlay || tutorialIsOpen) return;
  const state = ensureTutorialState();
  const wasCompleted = state.completedVersion >= TUTORIAL_VERSION;
  const wasSkipped = state.skippedVersion >= TUTORIAL_VERSION;
  tutorialReviewMode = wasCompleted;
  if (forceRestart) {
    tutorialStepIndex = 0;
    if (!wasCompleted) {
      state.skippedVersion = 0;
      state.skippedAt = '';
      state.currentStep = 0;
      state.startedAt = new Date().toISOString();
    }
  } else {
    if (wasCompleted || wasSkipped) return;
    tutorialStepIndex = Math.round(clampNumber(state.currentStep, 0, TUTORIAL_STEPS.length - 1, 0));
  }
  tutorialPreviousFocus = document.activeElement;
  tutorialIsOpen = true;
  overlay.hidden = false;
  document.body.classList.add('tutorial-open');
  setTutorialBackgroundInert(true);
  showTutorialStep(tutorialStepIndex);
}

function startTutorialFromSettings() {
  const state = ensureTutorialState();
  const paused = state.completedVersion < TUTORIAL_VERSION
    && state.skippedVersion < TUTORIAL_VERSION && !!state.startedAt;
  startTutorial(!paused);
}

function hideTutorialOverlay() {
  const overlay = document.getElementById('tutorial-overlay');
  tutorialIsOpen = false;
  tutorialTarget = null;
  tutorialRenderToken++;
  setTutorialControlsDisabled(false);
  if (overlay) overlay.hidden = true;
  document.body.classList.remove('tutorial-open');
  setTutorialBackgroundInert(false);
  renderTutorSettings();
  renderTutorPanel();
  focusVisibleAppSurface(tutorialPreviousFocus);
  tutorialPreviousFocus = null;
}

function pauseTutorial() {
  if (!tutorialIsOpen) return;
  if (tutorialReviewMode) {
    hideTutorialOverlay();
    toast('Tutorial replay closed.', 'xp');
    return;
  }
  if (!tutorialReviewMode) {
    const state = ensureTutorialState();
    state.currentStep = tutorialStepIndex;
    state.autoStart = false;
    save();
  }
  hideTutorialOverlay();
  toast('Tutorial paused. Resume it from Guide or Settings.', 'xp');
}

function skipTutorial() {
  if (!tutorialIsOpen) return;
  if (tutorialReviewMode) {
    hideTutorialOverlay();
    toast('Tutorial replay closed.', 'xp');
    return;
  }
  const state = ensureTutorialState();
  if (!tutorialReviewMode) {
    state.skippedVersion = TUTORIAL_VERSION;
    state.skippedAt = new Date().toISOString();
    state.currentStep = 0;
    state.autoStart = false;
    save();
  }
  hideTutorialOverlay();
  toast('Tour skipped. You can start it anytime from Settings.', 'xp');
}

function completeTutorial() {
  const state = ensureTutorialState();
  state.completedVersion = TUTORIAL_VERSION;
  state.completedAt = new Date().toISOString();
  state.skippedVersion = 0;
  state.skippedAt = '';
  state.currentStep = 0;
  state.autoStart = false;
  save();
  hideTutorialOverlay();
  toast('Tutorial complete. ' + selectedTutor().name + ' remains in Guide.', 'lvl');
}

function nextTutorialStep() {
  if (!tutorialIsOpen || tutorialStepBusy) return;
  if (tutorialStepIndex >= TUTORIAL_STEPS.length - 1) completeTutorial();
  else showTutorialStep(tutorialStepIndex + 1);
}

function previousTutorialStep() {
  if (!tutorialIsOpen || tutorialStepBusy || tutorialStepIndex <= 0) return;
  showTutorialStep(tutorialStepIndex - 1);
}

function maybeStartTutorial() {
  const state = S?.tutorial;
  const userKey = String(currentAuthUser?.id || 'guest');
  if (!S?.setupDone || !state?.autoStart
    || state.completedVersion >= TUTORIAL_VERSION || state.skippedVersion >= TUTORIAL_VERSION
    || tutorialAutoStartUser === userKey) return;
  tutorialAutoStartUser = userKey;
  startTutorial(false);
}

function handleTutorialKeydown(event) {
  if (!tutorialIsOpen) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    pauseTutorial();
    return;
  }
  if (event.key === 'ArrowRight' && !event.target.matches('input,textarea,select')) {
    event.preventDefault();
    if (tutorialStepBusy) return;
    nextTutorialStep();
    return;
  }
  if (event.key === 'ArrowLeft' && !event.target.matches('input,textarea,select')) {
    event.preventDefault();
    if (tutorialStepBusy) return;
    previousTutorialStep();
    return;
  }
  if (event.key !== 'Tab') return;
  const overlay = document.getElementById('tutorial-overlay');
  const focusable = [...overlay.querySelectorAll('button:not(:disabled),[href],input,select,textarea,[tabindex]:not([tabindex="-1"])')]
    .filter(element => element.offsetParent !== null);
  if (!focusable.length) return;
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (!focusable.includes(document.activeElement)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  } else if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

document.addEventListener('keydown', handleTutorialKeydown);
window.addEventListener('resize', scheduleTutorialSpotlightRefresh);
window.addEventListener('scroll', scheduleTutorialSpotlightRefresh, true);

async function signOutAccount() {
  if (!confirm('Sign out of this Google account? You will return to the local guest profile on this device.')) return;
  const expectedUserId = currentAuthUser?.id;
  if (!expectedUserId) return;
  const authContext = captureAuthContext();
  explicitSignOutInProgress = true;
  try {
    if (window.electron?.cloudSave) {
      const syncResult = await window.electron.cloudSave(S, expectedUserId);
      if (authContextChanged(authContext)) {
        toast('A different account signed in. Sign-out was cancelled.', 'ach');
        return;
      }
      if (!syncResult?.success) {
        toast('Could not sync your latest changes. Sign out was paused.', 'ach');
        return;
      }
    }
    if (window.electron?.signOut) {
      const result = await window.electron.signOut(expectedUserId);
      if (authContextChanged(authContext)) {
        toast('A different account signed in. Sign-out was cancelled.', 'ach');
        return;
      }
      if (!result?.success) { toast(result?.error || 'Could not sign out', 'ach'); return; }
    }
    currentAuthUser = null;
    handledAuthUserId = '';
    tutorialAutoStartUser = '';
    setActiveStorageUser(null);
    localStorage.removeItem(ACTIVE_ACCOUNT_KEY);
    localStorage.removeItem('kairo_has_account');
    // From here we own guest state; a late sign-in must win instead of us.
    const cleanupGeneration = authTransitionGeneration;
    const guestDiskState = await loadFromDisk(null);
    if (authTransitionGeneration !== cleanupGeneration || currentAuthUser) return;
    S = guestDiskState || loadStateFromStorageKey(PENDING_KEY) || defaultState();
    normalizeStateInPlace();
    returningLogin = false;
    if (S.setupDone) {
      document.getElementById('setup').style.display = 'none';
      setSetupBackgroundInert(false);
      initApp();
      toast('Signed out. Your local guest profile is active.', 'xp');
    } else {
      setupStep = 0;
      document.getElementById('setup').style.display = 'flex';
      if (!restoreOnboardingDraft()) renderSetupStep();
    }
  } finally {
    explicitSignOutInProgress = false;
  }
}

function initApp() {
  if (!S) S = defaultState();
  normalizeStateInPlace();
  syncLevelFromTotalXp();
  S.areas.forEach(syncAreaFromTotalXp);

  // Hide setup screen immediately if setup is complete; otherwise keep it visible.
  if (S.setupDone) {
    document.getElementById('setup').style.display = 'none';
    setSetupBackgroundInert(false);
  } else {
    return;
  }

  // Robust migration for saves from older versions
  const themeMap = {
    'cyber-blue': 'axiom',
    'matrix-green': 'phantom',
    'sunset-pink': 'ember',
    'midnight-purple': 'void',
    'crimson-red': 'bloodpact',
    'gold-luxe': 'sovereign',
    'nature': 'wilds'
  };
  if (S.theme && themeMap[S.theme]) S.theme = themeMap[S.theme];
  if (S.inventory && S.inventory.themes) {
    S.inventory.themes = S.inventory.themes.map(t => themeMap[t] || t);
  }
  if (S.gold === undefined) S.gold = 200;
  if (!S.lastDate) S.lastDate = today();
  if (!S.boosts) S.boosts = [];
  if (!S.inventory) S.inventory = { themes: ['axiom'], customs: [] };
  if (!S.inventory.themes) S.inventory.themes = ['axiom'];
  if (!S.inventory.customs) S.inventory.customs = [];
  if (!S.generatedHabitIds) S.generatedHabitIds = [];
  if (!S.theme) S.theme = 'axiom';
  if (S.faction === undefined) S.faction = null;
  if (!S.experienceMode) S.experienceMode = S.displayMode === 'minimal' ? 'focus' : 'adventure';
  S.displayMode = S.experienceMode === 'focus' ? 'minimal' : 'cyber';
  if (S.focusArea === undefined) S.focusArea = '';
  if (!S.dayRecords || !Array.isArray(S.dayRecords))
    S.dayRecords = [{ date: today(), habitsCompleted: [], questsCompleted: [], xpEarned: 0, focusNote: '' }];
  if (!S.debuffs) S.debuffs = [];
  if (!S.areas || !S.areas.length) S.areas = defaultState().areas;
  if (!S.quests || !Array.isArray(S.quests)) S.quests = defaultState().quests;
  if (!S.habits || !Array.isArray(S.habits)) S.habits = defaultState().habits;
  if (S.streakBonusClaimed7 === undefined) S.streakBonusClaimed7 = false;
  if (S.streakBonusClaimed30 === undefined) S.streakBonusClaimed30 = false;
  if (!S.avatar) S.avatar = null;
  if (!S.customColor) S.customColor = '#4a9eff';
  if (!S.activeCoach) S.activeCoach = 'sensei';
  if (!S.coachBondDays) S.coachBondDays = {};
  if (!S.unlockedCoaches) S.unlockedCoaches = ['sensei'];
  if (!S.equippedGear) S.equippedGear = {};
  if (!S.unlockedSkillNodes) S.unlockedSkillNodes = {};
  if (!S.runes) S.runes = [];
  if (S.lateLogCount === undefined) S.lateLogCount = 0;
  if (S.earlyMorningCount === undefined) S.earlyMorningCount = 0;
  if (S.hadStreakReset === undefined) S.hadStreakReset = false;
  if (!S.dailyChallenge || S.dailyChallenge.date !== today() || !S.dailyChallenge.id) S.dailyChallenge = generateDailyChallenge(today());
  if (S.areas) S.areas.forEach(a => { if (a.totalXp === undefined) a.totalXp = 0; });
  if (!S.weekPlan) S.weekPlan = { Mon:[], Tue:[], Wed:[], Thu:[], Fri:[], Sat:[], Sun:[] };

  applyDisplayMode();
  migrateAchievements();
  dayReset();
  refreshStreak();
  save();
  renderAll();

  // Guard against double-registration when initApp() is called again after auth or import.
  if (!initApp._started) {
    initApp._started = true;
    setInterval(() => {
      dayReset();
      cleanExpiredBoosts();
      renderTopBar();
      maybeFireReminders();
      save();
    }, 60000);
  }
  initBgAnimation();
  applyAxiomEffects();
  applyPhantomEffects();
  renderPlanner();
  maybeFireReminders();
  setTimeout(maybeStartTutorial, reduceMotion() ? 40 : 520);
}
initApp._started = false;

function migrateAchievements() {
  const latest = buildAchs();
  if (!S.achievements || !Array.isArray(S.achievements)) {
    S.achievements = latest;
    return;
  }
  const savedMap = {};
  S.achievements.forEach((a) => {
    if (a && a.id) savedMap[a.id] = a;
  });
  S.achievements = latest.map((latestAch) => {
    const saved = savedMap[latestAch.id];
    if (saved && saved.unlocked) {
      return { ...latestAch, unlocked: true, unlockedAt: saved.unlockedAt || today() };
    }
    return latestAch;
  });
}

function rebuildActivityDates() {
  const dates = new Set();
  (S.habits || []).forEach(habit => (habit.dates || []).forEach(date => { if (isDateString(date)) dates.add(date); }));
  (S.quests || []).forEach(quest => { if (quest.status === 'completed' && isDateString(quest.completedAt)) dates.add(quest.completedAt); });
  (S.activityLog || []).forEach(event => { if (isDateString(event.date)) dates.add(event.date); });
  (S.dayRecords || []).forEach(record => {
    if (isDateString(record.date) && ((record.habitsCompleted || []).length || (record.questsCompleted || []).length)) dates.add(record.date);
  });
  S.activityDates = [...dates].sort().slice(-1000);
  return S.activityDates;
}

function refreshStreak() {
  const previous = S.streak || 0;
  const dates = new Set(rebuildActivityDates());
  const t = new Date(`${today()}T00:00:00`);
  const todayKey = today();
  const yesterday = new Date(t);
  yesterday.setDate(yesterday.getDate() - 1);
  const yesterdayKey = dateKey(yesterday);
  let cursor = dates.has(todayKey) ? t : dates.has(yesterdayKey) ? yesterday : null;
  let count = 0;
  while (cursor) {
    const key = dateKey(cursor);
    if (!dates.has(key)) break;
    count++;
    cursor.setDate(cursor.getDate() - 1);
  }
  S.streak = count;
  if (previous > 0 && count === 0) {
    S.hadStreakReset = true;
    S.streakBonusClaimed7 = false;
    S.streakBonusClaimed30 = false;
  }
  return count;
}

function recordActivityEvent(type, sourceId, meta = {}) {
  const date = today();
  const firstToday = !(S.activityDates || []).includes(date);
  S.activityLog.push({
    id: nanoid(), date, type, sourceId: safeId(sourceId, 'source'),
    area: meta.area || '', questType: meta.questType || '', hour: new Date().getHours(),
  });
  const oldStreak = S.streak || 0;
  refreshStreak();
  if (firstToday && S.streak > oldStreak) {
    if (!S.coachBondDays[S.activeCoach]) S.coachBondDays[S.activeCoach] = 0;
    S.coachBondDays[S.activeCoach]++;
    if (!isFocusMode()) showStreakCoachQuote(S.streak);
    checkCoachUnlocks();
  }
}

function removeActivityEvent(type, sourceId, date = today()) {
  const index = S.activityLog.findIndex(event => event.type === type && event.sourceId === sourceId && event.date === date);
  if (index >= 0) S.activityLog.splice(index, 1);
  refreshStreak();
}

function dayReset() {
  const t = today();
  if (S.lastDate === t) { refreshStreak(); return; }
  S.lastDate = t;
  const dayName = new Date().toLocaleDateString('en-US', { weekday: 'short' }).slice(0, 3);
  if (dayName === 'Mon') {
    Object.keys(S.weekPlan).forEach(d => {
      S.weekPlan[d] = S.weekPlan[d].filter(t => !t.done);
      S.weekPlan[d].forEach(t => t.done = false);
    });
  }
  if (!S.dayRecords.find((r) => r.date === t)) {
    S.dayRecords.push({ date: t, habitsCompleted: [], questsCompleted: [], xpEarned: 0, focusNote: '' });
  }
  if (!S.dailyChallenge || S.dailyChallenge.date !== t) {
    S.dailyChallenge = generateDailyChallenge(t);
  }
  refreshStreak();
  save();
}

// ─── RENDER ──────────────────────────────────────────────────────────────────
function renderAll() {
  renderTopBar();
  renderMinimalHero();
  renderFocusToday();
  renderFocusWeekSummary();
  renderCharacter();
  renderLevel();
  renderPixelCharacter();
  renderTodayPlan();
  renderAreasHome();
  renderProgressAreas();
  renderHabitsHome();
  renderQuestsHome();
  renderDebuffs();
  renderFocus();
  renderDailyChallenge();
  restoreCosmetics();
  renderQuestsBoard();
  renderAchievements();
  renderSkills();
  renderArchive();
  renderShop();
  renderAvatarShop();
  renderSettings();
  renderTutorPanel();
  renderCoach();
  renderPlanner();
  setPlanTab(activePlanTab);
  checkAchievements();
}

function renderTopBar() {
  const axiom = S && S.theme === 'axiom' && !isMinimal();
  function setAndGlitch(id, val) {
    const el = document.getElementById(id);
    if (!el) return;
    el.textContent = val;
    if (axiom) {
      el.classList.remove('axiom-glitch');
      void el.offsetWidth;
      el.classList.add('axiom-glitch');
    }
  }
  setAndGlitch('top-streak', S.streak);
  setAndGlitch('top-level', S.level);
  setAndGlitch('top-gold', S.gold);
  const activeHabits = S.habits.filter(habit => habit.active !== false);
  const todayDone = activeHabits.filter(habit => habit.dates.includes(today())).length;
  const todaySummary = document.getElementById('top-today-done');
  if (todaySummary) todaySummary.textContent = `${todayDone}/${activeHabits.length}`;
  const factionBadgeEl = document.getElementById('top-faction-badge');
  if (factionBadgeEl) {
    const f = FACTIONS.find(f => f.id === S.faction);
    factionBadgeEl.innerHTML = f
      ? `<span style="font-size:8px;padding:1px 6px;border-radius:3px;background:rgba(${hexToRgb(f.color)},0.12);color:${f.color};border:0.5px solid rgba(${hexToRgb(f.color)},0.3);letter-spacing:.08em;margin-left:6px">${f.icon} ${f.name}</span>`
      : '';
  }
  renderCloudSyncLine();
}

let _prevStats = {};
function renderCharacter() {
  const av = document.getElementById('char-avatar');
  if (av && S.avatar) {
    av.innerHTML = `<img src="${S.avatar}" alt="avatar">`;
  } else if (av) {
    av.textContent = S.name.charAt(0).toUpperCase();
  }
  const name = document.getElementById('char-name');
  const cls = document.getElementById('char-class');
  if (name) name.textContent = S.name;
  if (cls) cls.textContent = S.cls;
  const eff = getEffectiveStats();
  ['hp', 'focus', 'energy', 'social', 'finance'].forEach((k) => {
    const bar = document.getElementById('s-' + k);
    const value = document.getElementById('sv-' + k);
    if (!bar || !value) return;
    bar.style.width = Math.min(100, eff[k]) + '%';
    value.textContent = eff[k];
    if (_prevStats[k] !== undefined && _prevStats[k] !== eff[k]) {
      bar.classList.remove('flash');
      requestAnimationFrame(() => { bar.classList.add('flash'); setTimeout(() => bar.classList.remove('flash'), 600); });
    }
  });
  _prevStats = { ...eff };
}

const LVL_TITLES = {
  1: 'Initiate',
  2: 'Awakened',
  3: 'Seeker',
  4: 'Apprentice',
  5: 'Operator',
  6: 'Focused',
  7: 'Disciplined',
  8: 'Relentless',
  9: 'Expert',
  10: 'Elite',
  11: 'Master',
  12: 'Ambitious Maker',
  13: 'Veteran',
  14: 'Strategist',
  15: 'Apex Builder',
  16: 'Mythic',
  17: 'Transcendent',
  18: 'Unstoppable',
  19: 'Legendary',
  20: 'Sovereign',
};
function lvlTitle(l) {
  return (LVL_TITLES[l] || `LV ${l} Operator`).toUpperCase();
}
function xpForLevel(l) {
  return 1000 + (l - 1) * 500;
}

function syncLevelFromTotalXp() {
  let remaining = Math.max(0, Math.round(S.totalXp || 0));
  let level = 1;
  let next = xpForLevel(level);
  while (remaining >= next && level < 999) {
    remaining -= next;
    level++;
    next = xpForLevel(level);
  }
  S.level = level;
  S.xp = remaining;
  S.xpNext = next;
}

function syncAreaFromTotalXp(area) {
  if (!area) return;
  let remaining = Math.max(0, Math.round(area.totalXp || 0));
  let level = 1;
  let next = 500;
  while (remaining >= next && level < 999) {
    remaining -= next;
    level++;
    next += 200;
  }
  area.lv = level;
  area.xp = remaining;
  area.next = next;
}

function renderLevel() {
  const level = document.getElementById('lvl-num');
  if (!level) return;
  level.textContent = S.level;
  document.getElementById('lvl-title').textContent = lvlTitle(S.level);
  const pct = Math.round((S.xp / S.xpNext) * 100);
  document.getElementById('xpbar-fill').style.width = pct + '%';
  document.getElementById('xp-cur').textContent = S.xp.toLocaleString() + ' XP';
  document.getElementById('xp-next').textContent = `LV ${S.level + 1} → ${S.xpNext.toLocaleString()}`;
  document.getElementById('stat-totalxp').textContent = S.totalXp.toLocaleString();
  document.getElementById('stat-quests').textContent = S.questsDone;
  const unl = S.achievements.filter((a) => a.unlocked).length;
  document.getElementById('stat-achs').textContent = `${unl} / 32`;
}

function renderPixelCharacter() {
  const root = document.getElementById('pixel-character');
  const body = document.getElementById('character-body-layer');
  const head = document.getElementById('character-head-image');
  const stage = document.getElementById('character-stage');
  if (!root || !body || !head || !stage) return;
  const presentation = S.character?.presentation === 'feminine' ? 'feminine' : 'masculine';
  root.classList.toggle('masculine', presentation === 'masculine');
  root.classList.toggle('feminine', presentation === 'feminine');
  body.src = `assets/kairo-avatar-${presentation}-body.png`;
  head.src = `assets/kairo-avatar-${presentation}-head.png`;
  head.alt = '';
  root.setAttribute('role', 'img');
  root.setAttribute('aria-label', presentation === 'feminine'
    ? 'Feminine pixel character with a hair bun, white tank and high-thigh denim shorts, facing forward'
    : 'Masculine pixel character with a buzz cut, white tank and blue jeans, facing forward');
  stage.removeAttribute('role');
  stage.removeAttribute('aria-label');
  stage.classList.toggle('has-visor', S.character?.equipped?.accessory === 'avatar_neon_visor');
  stage.classList.toggle('has-aura', S.character?.equipped?.aura === 'avatar_blue_aura');
  scheduleAvatarBlink();
  scheduleAvatarIdleGesture();
}

let avatarLookFrame = null;
// Three motion channels chasing one target at different speeds: the eyes dart
// first, the head turns after them, the body weight-shifts last. That cascade
// is what makes the follow feel human instead of robotic.
const avatarMotion = {
  targetX: 0, targetY: 0,
  eyeX: 0, eyeY: 0,
  headX: 0, headY: 0,
  bodyX: 0, bodyY: 0,
};
let avatarPointer = null;
let avatarFacing = 0;
let avatarBlinkTimer = null;
let avatarBlinkEndTimer = null;
let avatarGestureTimer = null;
let avatarGestureEndTimer = null;

function applyAvatarMotion(root) {
  root.style.setProperty('--body-x', `${(avatarMotion.bodyX * 3.4).toFixed(2)}px`);
  root.style.setProperty('--body-y', `${(avatarMotion.bodyY * 1.5).toFixed(2)}px`);
  root.style.setProperty('--body-r', `${(avatarMotion.bodyX * 1.6).toFixed(2)}deg`);
  root.style.setProperty('--look-x', `${(avatarMotion.headX * 4.6).toFixed(2)}px`);
  root.style.setProperty('--look-y', `${(avatarMotion.headY * 2.8).toFixed(2)}px`);
  root.style.setProperty('--look-r', `${(avatarMotion.headX * 3.6).toFixed(2)}deg`);
  root.style.setProperty('--eye-x', `${(avatarMotion.eyeX * 3.2).toFixed(2)}px`);
  root.style.setProperty('--eye-y', `${(avatarMotion.eyeY * 1.7).toFixed(2)}px`);
}

// The look target is the true angle from the character's face with a distance
// falloff — clamping each axis against the stage box made a cursor slightly
// above the stage read as "stare at the ceiling".
function updateAvatarTargetFromPointer() {
  if (!avatarPointer) return;
  const stage = document.getElementById('character-stage');
  if (!stage) return;
  const rect = stage.getBoundingClientRect();
  const faceX = rect.left + rect.width / 2;
  const faceY = rect.top + rect.height * 0.3;
  const dx = avatarPointer.x - faceX;
  const dy = avatarPointer.y - faceY;
  const dist = Math.hypot(dx, dy) || 1;
  const strength = Math.min(1, dist / 420);
  avatarMotion.targetX = (dx / dist) * strength;
  avatarMotion.targetY = (dy / dist) * strength * 0.9;
  setAvatarFacing(avatarMotion.targetX > 0.55 ? 1 : avatarMotion.targetX < -0.55 ? -1 : 0);
}

// Facing pose: a slow CSS-transitioned weight shift toward the cursor side,
// so the whole body gradually turns after the head has already committed.
function setAvatarFacing(face) {
  if (avatarFacing === face) return;
  avatarFacing = face;
  const root = document.getElementById('pixel-character');
  if (!root) return;
  root.classList.toggle('facing-right', face === 1);
  root.classList.toggle('facing-left', face === -1);
}

function animateAvatarMotion() {
  const root = document.getElementById('pixel-character');
  if (!root) { avatarLookFrame = null; return; }
  updateAvatarTargetFromPointer();
  avatarMotion.eyeX += (avatarMotion.targetX - avatarMotion.eyeX) * 0.28;
  avatarMotion.eyeY += (avatarMotion.targetY - avatarMotion.eyeY) * 0.28;
  avatarMotion.headX += (avatarMotion.targetX - avatarMotion.headX) * 0.11;
  avatarMotion.headY += (avatarMotion.targetY - avatarMotion.headY) * 0.11;
  avatarMotion.bodyX += (avatarMotion.targetX - avatarMotion.bodyX) * 0.045;
  avatarMotion.bodyY += (avatarMotion.targetY - avatarMotion.bodyY) * 0.045;
  applyAvatarMotion(root);
  const remaining =
    Math.abs(avatarMotion.targetX - avatarMotion.eyeX) + Math.abs(avatarMotion.targetY - avatarMotion.eyeY) +
    Math.abs(avatarMotion.targetX - avatarMotion.headX) + Math.abs(avatarMotion.targetY - avatarMotion.headY) +
    Math.abs(avatarMotion.targetX - avatarMotion.bodyX) + Math.abs(avatarMotion.targetY - avatarMotion.bodyY);
  if (remaining > 0.008) avatarLookFrame = requestAnimationFrame(animateAvatarMotion);
  else {
    ['eye', 'head', 'body'].forEach(part => {
      avatarMotion[part + 'X'] = avatarMotion.targetX;
      avatarMotion[part + 'Y'] = avatarMotion.targetY;
    });
    applyAvatarMotion(root);
    avatarLookFrame = null;
  }
}

function setAvatarMotionTarget(x, y) {
  avatarMotion.targetX = Math.max(-1, Math.min(1, x));
  avatarMotion.targetY = Math.max(-1, Math.min(1, y));
  if (!avatarLookFrame) avatarLookFrame = requestAnimationFrame(animateAvatarMotion);
}

function resetAvatarMotion(immediate = false) {
  avatarPointer = null;
  setAvatarFacing(0);
  if (immediate) {
    avatarMotion.targetX = 0;
    avatarMotion.targetY = 0;
    ['eye', 'head', 'body'].forEach(part => {
      avatarMotion[part + 'X'] = 0;
      avatarMotion[part + 'Y'] = 0;
    });
    if (avatarLookFrame) cancelAnimationFrame(avatarLookFrame);
    avatarLookFrame = null;
    const root = document.getElementById('pixel-character');
    if (root) applyAvatarMotion(root);
    return;
  }
  setAvatarMotionTarget(0, 0);
}

document.addEventListener('pointermove', event => {
  if (reduceMotion() || isFocusMode() || currentTab !== 'home' || !S?.setupDone) return;
  const setup = document.getElementById('setup');
  if (setup && setup.style.display !== 'none') return;
  if (!document.getElementById('pixel-character')) return;
  // Only store the pointer here; the rAF loop reads the stage rect once per
  // frame instead of forcing a layout read on every pointer event.
  avatarPointer = { x: event.clientX, y: event.clientY };
  if (!avatarLookFrame) avatarLookFrame = requestAnimationFrame(animateAvatarMotion);
});

document.documentElement.addEventListener('mouseleave', resetAvatarMotion);
window.addEventListener('blur', resetAvatarMotion);

function scheduleAvatarBlink() {
  if (avatarBlinkTimer || reduceMotion()) return;
  avatarBlinkTimer = setTimeout(() => {
    avatarBlinkTimer = null;
    const root = document.getElementById('pixel-character');
    if (root && currentTab === 'home' && !isFocusMode()) {
      root.classList.add('is-blinking');
      clearTimeout(avatarBlinkEndTimer);
      avatarBlinkEndTimer = setTimeout(() => root.classList.remove('is-blinking'), 135);
    }
    scheduleAvatarBlink();
  }, 2400 + Math.random() * 3600);
}

function scheduleAvatarIdleGesture() {
  if (avatarGestureTimer || reduceMotion()) return;
  avatarGestureTimer = setTimeout(() => {
    avatarGestureTimer = null;
    const root = document.getElementById('pixel-character');
    if (root && currentTab === 'home' && !isFocusMode()) {
      root.classList.add('is-idle-gesture');
      clearTimeout(avatarGestureEndTimer);
      avatarGestureEndTimer = setTimeout(() => root.classList.remove('is-idle-gesture'), 2350);
    }
    scheduleAvatarIdleGesture();
  }, 10500 + Math.random() * 8500);
}

function renderTodayPlan() {
  const list = document.getElementById('today-plan-list');
  if (!list) return;
  const dateLabel = document.getElementById('today-plan-date');
  const progressFill = document.getElementById('today-plan-progress-fill');
  const progress = document.getElementById('today-plan-progress');
  const progressLabel = document.getElementById('today-plan-progress-label');
  const statusAlert = document.getElementById('today-status-alert');
  const date = new Date();
  const dateKeyToday = today();
  const day = getTodayShort();
  const habits = S.habits.filter(habit => habit.active !== false);
  const tasks = S.weekPlan[day] || [];
  const challenge = S.dailyChallenge;
  if (dateLabel) dateLabel.textContent = date.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });

  const rows = [];
  habits.forEach(habit => {
    const done = habit.dates.includes(dateKeyToday);
    rows.push(`<div class="today-plan-row ${done ? 'done' : ''}">
      <button type="button" class="chk ${done ? 'done' : ''}" onclick="toggleHabit('${habit.id}')" aria-label="${done ? 'Reopen' : 'Complete'} ${escapeHtml(habit.name)}" aria-pressed="${done}">${done ? '&#10003;' : ''}</button>
      <div><div class="today-plan-text">${escapeHtml(habit.name)}</div>${habit.cue ? `<div class="today-plan-time">${escapeHtml(habit.cue)}</div>` : ''}</div><span class="today-plan-kind">Habit</span></div>`);
  });
  tasks.forEach(task => {
    rows.push(`<div class="today-plan-row ${task.done ? 'done' : ''}">
      <button type="button" class="chk ${task.done ? 'done' : ''}" onclick="togglePlanTask('${day}','${task.id}')" aria-label="${task.done ? 'Reopen' : 'Complete'} ${escapeHtml(task.text)}" aria-pressed="${task.done}">${task.done ? '&#10003;' : ''}</button>
      <div><div class="today-plan-text">${escapeHtml(task.text)}</div>${task.time ? `<div class="today-plan-time">${escapeHtml(task.time)}</div>` : ''}</div><span class="today-plan-kind">Task</span></div>`);
  });
  if (challenge) {
    const challengeProgress = getDailyChallengeProgress(challenge);
    const canClaim = !challenge.completed && challengeProgress.complete;
    rows.push(`<div class="today-plan-row ${challenge.completed ? 'done' : ''}">
      <button type="button" class="chk ${challenge.completed ? 'done' : ''}" onclick="claimDailyChallenge()" ${canClaim ? '' : 'disabled'} aria-label="${challenge.completed ? 'Daily bonus claimed' : 'Claim daily bonus'}">${challenge.completed ? '&#10003;' : '★'}</button>
      <div><div class="today-plan-text">${escapeHtml(challenge.text)}</div><div class="today-plan-time">${challenge.completed ? `+${challenge.xpBonus} XP claimed` : `${escapeHtml(challengeProgress.label)} · +${challenge.xpBonus} XP`}</div></div><span class="today-plan-kind bonus">Bonus</span></div>`);
  }
  list.innerHTML = rows.length ? rows.join('') : `<div class="today-plan-empty"><strong style="display:block;color:var(--text);font-size:13px;margin-bottom:5px">Your day is clear.</strong>Open Plan to choose one useful next action.</div>`;

  const total = habits.length + tasks.length;
  const done = habits.filter(habit => habit.dates.includes(dateKeyToday)).length + tasks.filter(task => task.done).length;
  const pct = total ? Math.round(done / total * 100) : 0;
  if (progressFill) progressFill.style.width = `${pct}%`;
  if (progressLabel) progressLabel.textContent = `${done}/${total}`;
  if (progress) {
    progress.setAttribute('aria-valuemax', String(total));
    progress.setAttribute('aria-valuenow', String(done));
    progress.setAttribute('aria-valuetext', total ? `${done} of ${total} complete` : 'No items planned');
  }
  if (statusAlert) {
    statusAlert.style.display = S.debuffs.length ? 'block' : 'none';
    statusAlert.textContent = S.debuffs.length ? `⚠ ${S.debuffs.length} active status effect${S.debuffs.length === 1 ? '' : 's'} · Review in Progress` : '';
  }
}

function renderAreasHome() {
  const el = document.getElementById('areas-home');
  if (!el) return;
  const last7 = new Set(getLast7());
  el.innerHTML = S.areas
    .map((a) => {
      const areaHabits = S.habits.filter(habit => habit.area === a.id && habit.active !== false);
      const checkins = areaHabits.reduce((sum, habit) => sum + habit.dates.filter(date => last7.has(date)).length, 0);
      const possible = areaHabits.length * 7;
      const pct = isFocusMode()
        ? (possible ? Math.round(checkins / possible * 100) : 0)
        : Math.round((a.xp / a.next) * 100);
      return `<div class="area-item">
      <div class="area-top">
        <div class="area-name-row"><div class="area-dot" style="background:${a.color}"></div><span style="font-size:11px">${a.name}</span></div>
        <span style="font-size:11px;color:var(--muted)">${isFocusMode() ? `${checkins} check-ins` : `Lv ${a.lv}`}</span>
      </div>
      <div class="sbar" role="progressbar" aria-label="${escapeHtml(a.name)} progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><div class="sbar-fill" style="width:${pct}%;background:${a.color}"></div></div>
    </div>`;
    })
    .join('');
}

function renderProgressAreas() {
  const el = document.getElementById('areas-progress');
  if (!el) return;
  const last7 = new Set(getLast7());
  el.innerHTML = S.areas.map(area => {
    const habits = S.habits.filter(habit => habit.area === area.id && habit.active !== false);
    const checkins = habits.reduce((sum, habit) => sum + habit.dates.filter(date => last7.has(date)).length, 0);
    const possible = habits.length * 7;
    const pct = possible ? Math.round(checkins / possible * 100) : 0;
    return `<div class="focus-area-item">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px">
        <div style="display:flex;align-items:center;gap:8px"><span class="area-dot" style="background:${area.color}"></span><span style="font-size:14px;font-weight:650">${area.name}</span></div>
        <span style="font-size:12px;color:var(--muted)">${checkins} check-in${checkins === 1 ? '' : 's'}</span>
      </div>
      <div class="sbar" role="progressbar" aria-label="${escapeHtml(area.name)} weekly consistency" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" style="height:6px">
        <div class="sbar-fill" style="width:${pct}%;background:${area.color}"></div>
      </div>
    </div>`;
  }).join('');
}

function renderFocusToday() {
  const el = document.getElementById('focus-today-list');
  if (!el || !isFocusMode()) return;
  const t = today();
  const todayShort = getTodayShort();
  const habits = S.habits.filter(habit => habit.active !== false);
  const tasks = S.weekPlan[todayShort] || [];
  const goals = S.quests.filter(quest => quest.status === 'active').slice(0, 3);

  const habitRows = habits.slice(0, 6).map(habit => {
    const done = habit.dates.includes(t);
    return `<div class="focus-action-row">
      <button type="button" class="chk ${done ? 'done' : ''}" onclick="toggleHabit('${habit.id}')" aria-label="${done ? 'Mark incomplete' : 'Complete'} habit: ${escapeHtml(habit.name)}" aria-pressed="${done}">
        <svg width="8" height="6" viewBox="0 0 8 6"><path d="M1 3l2 2 4-4" stroke="white" stroke-width="1.5" fill="none" stroke-linecap="round"/></svg>
      </button>
      <div class="focus-action-main" style="${done ? 'text-decoration:line-through;color:var(--dim)' : ''}">${escapeHtml(habit.name)}${habit.cue ? `<div style="font-size:12px;color:var(--muted);margin-top:2px;text-decoration:none">${escapeHtml(habit.cue)}</div>` : ''}</div>
      <span class="focus-action-meta">Habit</span>
    </div>`;
  }).join('');

  const taskRows = tasks.slice(0, 6).map(task => `<div class="focus-action-row">
    <button type="button" class="chk ${task.done ? 'done' : ''}" onclick="togglePlanTask('${todayShort}','${task.id}')" aria-label="${task.done ? 'Mark incomplete' : 'Complete'} task: ${escapeHtml(task.text)}" aria-pressed="${task.done}">${task.done ? '&#10003;' : ''}</button>
    <div class="focus-action-main" style="${task.done ? 'text-decoration:line-through;color:var(--dim)' : ''}">${escapeHtml(task.text)}</div>
    <span class="focus-action-meta">${task.time ? escapeHtml(task.time) : 'Plan'}</span>
  </div>`).join('');

  const goalRows = goals.map(goal => {
    const stepsDone = goal.subtasks.filter(step => step.done).length;
    const ready = !goal.subtasks.length || stepsDone === goal.subtasks.length;
    return `<div class="focus-action-row">
      <button type="button" class="chk" onclick="completeQuest('${goal.id}')" aria-label="Complete goal: ${escapeHtml(goal.title)}" ${ready ? '' : 'disabled'} title="${ready ? 'Complete goal' : 'Finish every step first'}"></button>
      <div class="focus-action-main">${escapeHtml(goal.title)}</div>
      <span class="focus-action-meta">${goal.subtasks.length ? `${stepsDone}/${goal.subtasks.length} steps` : 'Goal'}</span>
    </div>`;
  }).join('');

  const hasActions = habits.length || tasks.length || goals.length;
  const sections = [
    habits.length ? `<section class="focus-section"><div class="focus-section-head"><div class="focus-section-title">Habits</div><button class="focus-link" onclick="navigateTo('skills')">View habits</button></div>${habitRows}${habits.length > 6 ? `<button class="focus-link" onclick="navigateTo('skills')">+ ${habits.length - 6} more</button>` : ''}</section>` : '',
    tasks.length ? `<section class="focus-section"><div class="focus-section-head"><div class="focus-section-title">Today's plan</div><span class="focus-action-meta">${tasks.filter(task => task.done).length}/${tasks.length}</span></div>${taskRows}${tasks.length > 6 ? `<div class="focus-action-meta" style="margin-top:8px">+ ${tasks.length - 6} more planned tasks</div>` : ''}</section>` : '',
    goals.length ? `<section class="focus-section"><div class="focus-section-head"><div class="focus-section-title">Priority goals</div><button class="focus-link" onclick="navigateTo('quests')">View goals</button></div>${goalRows}</section>` : '',
  ].join('');

  el.innerHTML = `<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap">
      <div><div class="focus-card-title">Today</div><div class="focus-card-subtitle">Keep the list short. Finish what matters before adding more.</div></div>
      <div class="focus-inline-actions">
        <button class="btn btn-ghost" onclick="openModal('habit-modal',this)">+ Habit</button>
        <button class="btn btn-primary" onclick="openModal('quest-modal',this)">+ Goal</button>
      </div>
    </div>
    ${hasActions ? sections : `<div class="focus-empty" style="margin-top:18px">
      <div class="focus-empty-title">Your day is clear</div>
      <div class="focus-empty-copy">Choose one small action to begin. You can always add more later.</div>
      <div class="focus-inline-actions"><button class="btn btn-ghost" onclick="openModal('habit-modal',this)">Add a habit</button><button class="btn btn-primary" onclick="openModal('quest-modal',this)">Add a goal</button></div>
    </div>`}`;
}

function renderFocusWeekSummary() {
  const el = document.getElementById('focus-week-summary');
  if (!el || !isFocusMode()) return;
  const last7 = new Set(getLast7());
  const checkins = S.habits.reduce((sum, habit) => sum + habit.dates.filter(date => last7.has(date)).length, 0);
  const activeDays = [...last7].filter(date => (S.activityDates || []).includes(date)).length;
  const goalsDone = S.quests.filter(quest => quest.status === 'completed' && last7.has(quest.completedAt)).length;
  el.innerHTML = `<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:16px">
      <div><div class="focus-card-title">This week</div><div class="focus-card-subtitle">A small reflection, not a score.</div></div>
      <button class="focus-link" onclick="navigateTo('archive')">Open progress &rarr;</button>
    </div>
    <div class="focus-week-grid">
      <div class="focus-week-stat"><div class="focus-week-value">${checkins}</div><div class="focus-week-label">habit check-ins</div></div>
      <div class="focus-week-stat"><div class="focus-week-value">${activeDays}</div><div class="focus-week-label">active days</div></div>
      <div class="focus-week-stat"><div class="focus-week-value">${goalsDone}</div><div class="focus-week-label">goals completed</div></div>
    </div>`;
}

function getLast7() {
  return Array.from({ length: 7 }, (_, i) => {
    const d = new Date();
    d.setDate(d.getDate() - (6 - i));
    return dateKey(d);
  });
}

function renderHabitsHome() {
  const el = document.getElementById('habits-home');
  if (!el) return;
  const days = getLast7();
  const t = today();
  el.innerHTML = S.habits
    .map(
      (h) =>
        `
    <div style="display:flex;align-items:center;justify-content:space-between;padding:6px 0;border-bottom:0.5px solid var(--border2)">
      <div style="display:flex;align-items:center;gap:8px">
        <button type="button" class="chk ${h.dates.includes(t) ? 'done' : ''}" onclick="toggleHabit('${h.id}')" data-hid="${h.id}" aria-label="${h.dates.includes(t) ? 'Mark incomplete' : 'Mark complete'}: ${escapeHtml(h.name)}" aria-pressed="${h.dates.includes(t)}">
          <svg width="8" height="6" viewBox="0 0 8 6"><path d="M1 3l2 2 4-4" stroke="white" stroke-width="1.5" fill="none" stroke-linecap="round"/></svg>
        </button>
        <span style="font-size:13px;color:${h.dates.includes(t) ? 'var(--green)' : 'var(--text)'}">${escapeHtml(h.name)}</span>
      </div>
      <div style="display:flex;align-items:center;gap:6px">
        <div class="hdots">${days.map((d) => `<div class="hdot ${h.dates.includes(d) ? (d === t ? 'today-done' : 'done') : ''}"></div>`).join('')}</div>
        <button onclick="deleteHabit('${h.id}')" title="Delete habit" style="background:none;border:none;color:var(--dim);font-size:14px;cursor:pointer;padding:0 2px;line-height:1;transition:color .15s" onmouseover="this.style.color='var(--red)'" onmouseout="this.style.color='var(--dim)'">×</button>
      </div>
    </div>`
    )
    .join('');
}

function renderQuestsHome() {
  const el = document.getElementById('quests-home');
  if (!el) return;
  const active = S.quests.filter((q) => q.status === 'active');
  const shown = active.slice(0, 8);
  el.innerHTML =
    shown
      .map(
        (q) =>
          `
    <div style="display:flex;align-items:flex-start;gap:8px;padding:7px 0;border-bottom:0.5px solid var(--border2)">
      <button type="button" class="chk" onclick="completeQuest('${q.id}')" style="margin-top:1px" aria-label="Complete ${escapeHtml(q.title)}"></button>
      <div style="flex:1">
        <div style="font-size:13px">${escapeHtml(q.title)}</div>
        <div style="display:flex;gap:5px;margin-top:3px">
          <span class="pill pill-${q.type} game-only">${q.type.toUpperCase()}</span>
          <span class="game-only" style="font-size:11px;color:var(--purple)">+${q.xp} XP</span>
        </div>
      </div>
    </div>`
      )
      .join('') ||
    '<div style="font-size:11px;color:var(--muted);padding:.5rem 0">No active goals.</div>';
  if (active.length > 8) {
    el.innerHTML += `<div style="font-size:10px;color:var(--blue);padding:6px 0;cursor:pointer" onclick="navigateTo('quests')">→ View all ${active.length} goals</div>`;
  }
}

function renderDebuffs() {
  const el = document.getElementById('debuffs-home');
  const count = document.getElementById('debuff-count');
  if (!el || !count) return;
  count.textContent = `${S.debuffs.length}/5`;
  if (!S.debuffs.length) {
    el.innerHTML = '<div style="font-size:11px;color:var(--green);padding:.5rem 0">✓ No active debuffs</div>';
    return;
  }
  el.innerHTML = S.debuffs
    .map(
      (d) => `
    <div class="debuff-row">
      <div class="debuff-icon">⚠</div>
      <span style="flex:1;font-size:12px">${escapeHtml(d.name)}</span>
      <span style="font-size:10px;color:var(--red);font-weight:500">${d.amount} ${d.stat.toUpperCase()}</span>
      <button onclick="clearDebuff('${d.id}')" style="background:none;border:none;color:var(--dim);font-size:14px;cursor:pointer;padding:0 2px;line-height:1">×</button>
    </div>`
    )
    .join('');
}

function renderFocus() {
  const rec = S.dayRecords.find((r) => r.date === today());
  const note = document.getElementById('focus-note');
  if (rec && note) note.value = rec.focusNote || '';
}

function renderDailyChallenge() {
  const el = document.getElementById('daily-challenge-widget');
  if (!el) return;
  const dc = S.dailyChallenge;
  if (!dc) return;
  const progress = getDailyChallengeProgress(dc);
  if (dc.completed) {
    el.innerHTML = `
      <div class="card-label">DAILY CHALLENGE <span style="color:var(--green)">✓ COMPLETE</span></div>
      <div style="font-size:11px;color:var(--dim);line-height:1.5">${dc.text}</div>
      <div style="font-size:10px;color:var(--green);margin-top:6px">+${dc.xpBonus} XP claimed</div>`;
  } else {
    el.innerHTML = `
      <div class="card-label">DAILY CHALLENGE <span style="color:var(--amber)">TODAY ONLY</span></div>
      <div style="font-size:12px;font-weight:500;margin-bottom:6px;line-height:1.5">${dc.text}</div>
      <div style="display:flex;align-items:center;justify-content:space-between">
        <span style="font-size:10px;color:var(--purple)">+${dc.xpBonus} XP bonus</span>
        <button class="btn btn-primary" onclick="claimDailyChallenge()" ${progress.complete ? '' : 'disabled'} aria-disabled="${!progress.complete}">${progress.complete ? 'CLAIM' : escapeHtml(progress.label)}</button>
      </div>`;
  }
}

function getDailyChallengeProgress(dc) {
  const t = today();
  const record = S.dayRecords.find(item => item.date === t) || { habitsCompleted: [], questsCompleted: [] };
  const habitEvents = S.activityLog.filter(event => event.date === t && event.type === 'habit');
  const questEvents = S.activityLog.filter(event => event.date === t && event.type === 'quest');
  const habitCount = new Set(record.habitsCompleted || []).size;
  const activeHabits = S.habits.filter(habit => habit.active !== false);
  let complete = false;
  let label = 'NOT YET';
  switch (dc.id) {
    case 'all_habits':
      complete = activeHabits.length > 0 && activeHabits.every(habit => habit.dates.includes(t));
      label = `${habitCount}/${activeHabits.length}`;
      break;
    case 'quest_side': complete = questEvents.some(event => event.questType === 'side'); break;
    case 'three_before_noon':
      complete = new Set(habitEvents.filter(event => event.hour < 12).map(event => event.sourceId)).size >= 3;
      label = `${new Set(habitEvents.filter(event => event.hour < 12).map(event => event.sourceId)).size}/3`;
      break;
    case 'focus_note': complete = sanitizeText(S.focusNote, 1000).length >= 3; break;
    case 'habit_body': complete = habitEvents.some(event => event.area === 'body'); break;
    case 'habit_mind': complete = habitEvents.some(event => event.area === 'mind'); break;
    case 'habit_career': complete = habitEvents.some(event => event.area === 'career'); break;
    case 'quest_main': complete = questEvents.some(event => event.questType === 'main'); break;
    case 'create_item': complete = S.habits.some(habit => habit.createdAt === t) || S.quests.some(quest => quest.createdAt === t); break;
    case 'four_habits': complete = habitCount >= 4; label = `${habitCount}/4`; break;
    case 'habit_finance': complete = habitEvents.some(event => event.area === 'finance'); break;
    case 'habit_social': complete = habitEvents.some(event => event.area === 'social'); break;
    case 'habit_creative': complete = habitEvents.some(event => event.area === 'creative'); break;
    case 'quest_epic': complete = questEvents.some(event => event.questType === 'epic'); break;
    case 'before_eight': complete = habitEvents.some(event => event.hour < 8); break;
  }
  return { complete, label: complete ? 'READY' : label };
}

function claimDailyChallenge() {
  if (!S.dailyChallenge || S.dailyChallenge.completed) return;
  const progress = getDailyChallengeProgress(S.dailyChallenge);
  if (!progress.complete) {
    toast('Challenge not complete yet.', 'ach');
    return;
  }
  S.dailyChallenge.completed = true;
  awardXp(S.dailyChallenge.xpBonus, 'Daily Challenge');
  save();
  renderDailyChallenge();
  renderTodayPlan();
  renderLevel();
  renderTopBar();
  toast(`⚡ Daily Challenge complete! +${S.dailyChallenge.xpBonus} XP`, 'lvl');
}

let questFilter = 'all';
function renderQuestsBoard() {
  const el = document.getElementById('quests-board');
  let filtered = S.quests;
  if (questFilter === 'completed') filtered = S.quests.filter((q) => q.status === 'completed');
  else if (questFilter !== 'all') filtered = S.quests.filter((q) => q.status === 'active' && q.type === questFilter);
  else filtered = S.quests.filter((q) => q.status === 'active');

  el.innerHTML = filtered
    .map((q) => {
      const c = { main: '#4a9eff', side: '#6b7099', epic: '#f5a623', boss: '#ff5555' }[q.type] || '#6b7099';
      const subtasks =
        q.subtasks && q.subtasks.length
          ? `<div style="margin:8px 0">
      ${q.subtasks
        .map(
          (s) => `<div style="display:flex;align-items:center;gap:6px;padding:3px 0">
        <button type="button" class="chk ${s.done ? 'done' : ''}" onclick="toggleSubtask('${q.id}','${s.id}')" aria-label="${s.done ? 'Reopen' : 'Complete'} step: ${escapeHtml(s.title)}" aria-pressed="${s.done}">
          <svg width="7" height="5" viewBox="0 0 7 5"><path d="M1 2.5l1.5 1.5L6 1" stroke="white" stroke-width="1.2" fill="none" stroke-linecap="round"/></svg>
        </button>
        <span style="font-size:12px;color:${s.done ? 'var(--dim)' : 'var(--text)'};text-decoration:${s.done ? 'line-through' : 'none'}">${escapeHtml(s.title)}</span>
      </div>`
        )
        .join('')}
      <div style="font-size:9px;color:var(--muted);margin-top:3px">${q.subtasks.filter((s) => s.done).length}/${q.subtasks.length} subtasks</div>
    </div>`
          : '';
      const isDone = q.status === 'completed';
      const stepsReady = !q.subtasks.length || q.subtasks.every(step => step.done);
      return `<div class="quest-card" style="border-color:${c}22">
      <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:8px">
        <span class="pill pill-${q.type} game-only">${q.type.toUpperCase()}</span>
        <div style="display:flex;gap:5px;align-items:center">
          ${!isDone ? `<button class="btn btn-ghost" onclick="completeQuest('${q.id}')" ${stepsReady ? '' : 'disabled'} aria-disabled="${!stepsReady}">${stepsReady ? (isFocusMode() ? 'DONE' : 'COMPLETE') : 'FINISH STEPS'}</button>` : `<button class="btn btn-ghost" onclick="undoQuestCompletion('${q.id}')">UNDO</button><span class="pill pill-done">DONE</span>`}
      <button class="btn btn-danger" onclick="deleteQuest('${q.id}')" title="Delete goal">✕</button>
        </div>
      </div>
      <div style="font-size:14px;font-weight:500;margin-bottom:4px;line-height:1.4">${escapeHtml(q.title)}</div>
      ${q.desc ? `<div style="font-size:12px;color:var(--muted);margin-bottom:8px;line-height:1.5">${escapeHtml(q.desc)}</div>` : ''}
      ${subtasks}
      <div style="display:flex;gap:8px">
        <span class="game-only" style="font-size:11px;color:var(--purple)">+${q.xp} XP</span>
        ${q.gold ? `<span class="game-only" style="font-size:11px;color:var(--amber)">+${q.gold} gold</span>` : ''}
      </div>
    </div>`;
    })
    .join('') || '<div style="font-size:11px;color:var(--muted);padding:1rem;grid-column:1/-1">No goals in this category.</div>';
}

let achFilter = 'all';
function renderAchievements() {
  const el = document.getElementById('ach-grid');
  const unl = S.achievements.filter((a) => a.unlocked).length;
  document.getElementById('ach-unlocked-count').textContent = unl;
  const rarityBg = { S: 'rgba(139,127,255,.12)', A: 'rgba(245,166,35,.12)', B: 'rgba(31,214,138,.12)', C: 'rgba(74,158,255,.12)' };
  const rarityBorder = {
    S: 'rgba(139,127,255,.2)',
    A: 'rgba(245,166,35,.2)',
    B: 'rgba(31,214,138,.2)',
    C: 'rgba(74,158,255,.2)',
  };
  let filtered = S.achievements;
  if (achFilter === 'unlocked') filtered = S.achievements.filter((a) => a.unlocked);
  else if (achFilter !== 'all') filtered = S.achievements.filter((a) => a.rarity === achFilter);
  el.innerHTML = filtered
    .map(
      (a) =>
        `
    <div class="ach-card ${a.unlocked ? 'r' + a.rarity + '-card' : ''}" style="opacity:${a.unlocked ? 1 : 0.35};${
          a.unlocked
            ? `background:${rarityBg[a.rarity]};border-color:${rarityBorder[a.rarity]}`
            : ''
        }" title="Unlock: ${a.cond}">
      <div class="ach-icon r${a.rarity}">${a.rarity}</div>
      <div class="ach-name">${a.name}</div>
      <div class="ach-desc">${a.desc}</div>
      ${a.unlocked ? `<div class="ach-xp r${a.rarity}">+${a.xpR} XP</div>` : ''}
    </div>`
    )
    .join('');
}

function renderSkills() {
  const el = document.getElementById('skills-areas');
  const minimal = isMinimal();
  el.innerHTML = S.areas.map((a) => {
    const habits = S.habits.filter((h) => h.area === a.id);
    const pct = Math.round((a.xp / a.next) * 100);
    const slot = AREA_TO_SLOT[a.id] || '';
    const areaGear = GEAR.filter(g => g.area === a.id);
    const tree = SKILL_TREES[a.id] || [];
    const unlockedNodes = S.unlockedSkillNodes[a.id] || [];
    const bank = a.totalXp || 0;

    const habitsHtml = habits.length
      ? habits.map(h => `
        <div class="habit-line">
          <span style="font-size:13px">${escapeHtml(h.name)}${h.cue ? `<span style="display:block;font-size:11px;color:var(--muted);margin-top:2px">${escapeHtml(h.cue)}</span>` : ''}</span>
          <div style="display:flex;gap:8px;align-items:center">
            <span class="game-only" style="font-size:11px;color:var(--purple)">+${h.xp} XP</span>
            <span class="game-only" style="font-size:11px;padding:2px 6px;border-radius:3px;background:rgba(74,158,255,.1);color:var(--blue)">${h.rarity}</span>
            <span style="font-size:11px;color:var(--muted)">×${h.dates.length}</span>
            <button onclick="deleteHabit('${h.id}')" title="Delete habit" style="background:none;border:none;color:var(--dim);font-size:13px;cursor:pointer;padding:0 2px;line-height:1;transition:color .15s" onmouseover="this.style.color='var(--red)'" onmouseout="this.style.color='var(--dim)'">×</button>
          </div>
        </div>`).join('')
      : '<div style="font-size:10px;color:var(--dim)">No habits linked.</div>';

    const gearHtml = `<div style="margin-top:10px;border-top:0.5px solid var(--border2);padding-top:10px">
      <div style="font-size:9px;color:var(--blue);letter-spacing:.1em;margin-bottom:6px">GEAR — ${slot.toUpperCase()}</div>
      <div style="display:flex;flex-direction:column;gap:4px">
        ${areaGear.map(g => {
          const unlocked = a.lv >= g.areaLv;
          const equipped = S.equippedGear[g.slot] === g.id;
          return `<div class="gear-piece-row" style="opacity:${unlocked ? 1 : .4}">
            <div style="display:flex;align-items:center;gap:7px;min-width:0;flex:1">
              <span style="font-size:16px;flex-shrink:0">${g.icon}</span>
              <div style="min-width:0">
                <div style="font-size:10px;font-weight:500">${g.name}</div>
                <div style="font-size:9px;color:var(--muted)">${g.bonusDesc}</div>
              </div>
            </div>
            <div style="flex-shrink:0">
              ${!unlocked
                ? `<span style="font-size:9px;color:var(--dim)">Lv ${g.areaLv}</span>`
                : equipped
                  ? `<button class="btn btn-danger" style="font-size:9px;padding:3px 8px" onclick="unequipGear('${g.slot}')">UNEQUIP</button>`
                  : `<button class="btn btn-primary" style="font-size:9px;padding:3px 8px" onclick="equipGear('${g.id}')">EQUIP</button>`}
            </div>
          </div>`;
        }).join('')}
      </div>
    </div>`;

    const skillHtml = `<div style="margin-top:10px;border-top:0.5px solid var(--border2);padding-top:10px">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
        <div style="font-size:9px;color:var(--blue);letter-spacing:.1em">SKILL TREE</div>
        <div style="font-size:9px;color:var(--muted)">Bank: ${bank.toLocaleString()} XP</div>
      </div>
      <div class="skill-chain">
        ${tree.map((node, i) => {
          const isUnlocked = unlockedNodes.includes(i);
          const isAvail = !isUnlocked && (i === 0 || unlockedNodes.includes(i - 1));
          const canAfford = bank >= node.cost;
          const dotStyle = isUnlocked
            ? `background:${a.color}33;border-color:${a.color}`
            : isAvail ? `border-color:${a.color}88` : '';
          const title = isUnlocked
            ? node.bonusDesc + ' (unlocked)'
            : isAvail
              ? node.bonusDesc + (canAfford ? ` — cost ${node.cost} XP` : ` — need ${node.cost - bank} more XP`)
              : 'Unlock previous node first';
          return (i > 0 ? '<div class="skill-node-line"></div>' : '') +
            `<div class="skill-node" onclick="${isAvail ? `unlockSkillNode('${a.id}',${i})` : ''}" title="${title}">
              <div class="skill-node-dot ${isUnlocked ? 'unlocked' : isAvail ? 'available' : ''}" style="${dotStyle}">${isUnlocked ? '✓' : i + 1}</div>
              <div class="skill-node-label" style="color:${isUnlocked ? a.color : 'var(--muted)'}">${node.name}</div>
            </div>`;
        }).join('')}
      </div>
    </div>`;

    return `<div class="skill-area-card" style="border-color:${a.color}22">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px">
        <div style="display:flex;align-items:center;gap:7px">
          <div style="width:8px;height:8px;border-radius:50%;background:${a.color}"></div>
          <span style="font-size:13px;font-weight:500">${a.name}</span>
        </div>
        <span style="font-size:11px;color:var(--muted)">${minimal ? `${habits.reduce((sum, h) => sum + h.dates.length, 0)} check-ins` : `Lv ${a.lv} · ${a.xp}/${a.next} XP`}</span>
      </div>
      ${minimal ? '' : `<div class="sbar" style="margin-bottom:12px"><div class="sbar-fill" style="width:${pct}%;background:${a.color}"></div></div>`}
      ${habitsHtml}
      ${minimal ? '' : gearHtml}
      ${minimal ? '' : skillHtml}
    </div>`;
  }).join('');
}

function renderArchive() {
  const totalCheckins = S.habits.reduce((sum, habit) => sum + habit.dates.length, 0);
  document.getElementById('arch-totalxp').textContent = (isFocusMode() ? totalCheckins : S.totalXp).toLocaleString();
  document.getElementById('arch-quests').textContent = S.questsDone;
  document.getElementById('arch-days').textContent = isFocusMode() ? (S.activityDates || []).length : S.dayRecords.length;
  const chart = document.getElementById('xp-chart');
  const last30 = [...S.dayRecords].sort((a, b) => a.date.localeCompare(b.date)).slice(-30);
  const values = last30.map(record => isFocusMode()
    ? (record.habitsCompleted.length + record.questsCompleted.length)
    : record.xpEarned);
  const maxXp = Math.max(...values, 1);
  chart.innerHTML =
    last30
      .map((r) => {
        const value = isFocusMode() ? (r.habitsCompleted.length + r.questsCompleted.length) : r.xpEarned;
        const h = Math.max(4, Math.round((value / maxXp) * 66));
        return `<div class="arch-bar" title="${r.date}: ${value} ${isFocusMode() ? 'completed actions' : 'XP'}" style="flex:1;min-width:4px;height:${h}px"></div>`;
      })
      .join('') || '<div style="font-size:11px;color:var(--dim);width:100%;text-align:center;padding-bottom:8px">No data yet.</div>';
  const done = S.quests.filter((q) => q.status === 'completed');
  document.getElementById('arch-quests-list').innerHTML = done.length
    ? done
        .map(
          (q) =>
            `<div style="display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:0.5px solid var(--border2)">
        <div style="font-size:13px">${escapeHtml(q.title)}</div>
        <div style="display:flex;gap:8px;align-items:center">
          <span class="game-only" style="font-size:11px;color:var(--purple)">+${q.xp} XP</span>
          <span class="pill pill-done">DONE</span>
        </div>
      </div>`
        )
        .join('')
    : '<div style="font-size:13px;color:var(--muted);padding:.75rem 0">No completed goals yet.</div>';
}

// ─── SHOP ────────────────────────────────────────────────────────────────────
function hexToRgb(hex) {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return `${r},${g},${b}`;
}

const FACTIONS = [
  {
    id: 'warrior',
    name: 'WARRIOR',
    icon: '⚔',
    desc: 'Forged in battle. Driven by blood and fire.',
    color: '#cc3333',
    themes: ['bloodpact', 'void', 'phantom'],
    themeNames: ['BLOODPACT', 'VOID', 'PHANTOM'],
  },
  {
    id: 'sage',
    name: 'SAGE',
    icon: '🌿',
    desc: 'Patient. Rooted. Sees what others miss.',
    color: '#4a9e6b',
    themes: ['wilds', 'ember', 'zen'],
    themeNames: ['WILDS', 'EMBER'],
  },
  {
    id: 'sovereign',
    name: 'SOVEREIGN',
    icon: '👑',
    desc: 'Power. Precision. Above all others.',
    color: '#d4af37',
    themes: ['sovereign', 'axiom', 'blueprint'],
    themeNames: ['SOVEREIGN', 'AXIOM'],
  },
];

function selectFaction(factionId) {
  S.faction = S.faction === factionId ? null : factionId;
  save();
  renderShop();
}

function toggleFaction(factionId) {
  const content = document.getElementById('faction-content-' + factionId);
  const chevron = document.getElementById('faction-chevron-' + factionId);
  if (!content) return;
  const isOpen = content.style.display !== 'none';
  content.style.display = isOpen ? 'none' : 'block';
  if (chevron) chevron.textContent = isOpen ? '▸' : '▾';
}

const THEMES = {
  'axiom': {
    name: 'AXIOM',
    price: 0,
    colors: { blue: '#4a9eff', purple: '#8b7fff', green: '#1fd68a', amber: '#f5a623', red: '#ff5555', pink: '#e05c8a' },
  },
  'phantom': {
    name: 'PHANTOM',
    price: 300,
    colors: { blue: '#00ff88', purple: '#7fffaa', green: '#00ff88', amber: '#ddff00', red: '#ff4444', pink: '#88ff44' },
  },
  'ember': {
    name: 'EMBER',
    price: 300,
    colors: { blue: '#ff6b9d', purple: '#c084fc', green: '#fb923c', amber: '#facc15', red: '#ef4444', pink: '#ec4899' },
  },
  'void': {
    name: 'VOID',
    price: 400,
    colors: { blue: '#a78bfa', purple: '#c084fc', green: '#34d399', amber: '#fbbf24', red: '#f87171', pink: '#e879f9' },
  },
  'bloodpact': {
    name: 'BLOODPACT',
    price: 500,
    colors: { blue: '#f87171', purple: '#fb7185', green: '#34d399', amber: '#fbbf24', red: '#dc2626', pink: '#f472b6' },
  },
  'sovereign': {
    name: 'SOVEREIGN',
    price: 800,
    colors: { blue: '#fbbf24', purple: '#fde047', green: '#a3e635', amber: '#fcd34d', red: '#f87171', pink: '#f59e0b' },
  },
  'wilds': {
    name: 'WILDS',
    price: 800,
    colors: { blue: '#4a9e6b', purple: '#2d7a4f', green: '#6dbf8a', amber: '#a8c97f', red: '#c0392b', pink: '#6dbf8a' },
    vars: {
      '--s1': '#0a0f0a',
      '--s2': '#0f150f',
      '--s3': '#141d14',
      '--border': 'rgba(74,158,107,0.2)',
      '--border2': 'rgba(74,158,107,0.1)',
      '--text': '#d4e8d4',
      '--muted': '#7aab8a',
      '--dim': '#4a6b4a',
    },
  },
};

const POTIONS = [
  { id: 'pot_2x_1h', name: 'XP Potion I', desc: '2× XP for 1 hour', price: 100, type: 'xp', mult: 2, duration: 3600000, icon: '⚗' },
  { id: 'pot_2x_4h', name: 'XP Potion II', desc: '2× XP for 4 hours', price: 300, type: 'xp', mult: 2, duration: 14400000, icon: '⚗' },
  { id: 'pot_3x_1h', name: 'XP Elixir', desc: '3× XP for 1 hour', price: 400, type: 'xp', mult: 3, duration: 3600000, icon: '⚗' },
  { id: 'pot_2x_24h', name: 'Day of Power', desc: '2× XP for 24 hours', price: 1000, type: 'xp', mult: 2, duration: 86400000, icon: '⚗' },
  { id: 'heal_full', name: 'Full Heal', desc: 'Restore all stats to 100', price: 200, type: 'heal', icon: '❤' },
  { id: 'clear_debuff', name: 'Cleanse', desc: 'Clear all active debuffs', price: 150, type: 'cleanse', icon: '✦' },
];

function renderShop() {
  document.getElementById('shop-gold').textContent = S.gold;

  // Faction + themes section (themes are nested inside each faction row)
  const factionsEl = document.getElementById('shop-factions');
  if (factionsEl) {
    const factionsHTML = `
<div class="card g1" style="margin-bottom:12px">
  <div class="card-label" style="margin-bottom:4px">THEMES</div>
  <div style="font-size:10px;color:var(--muted);margin-bottom:16px">Choose your faction to unlock its themes. Switch anytime for free.</div>

  ${FACTIONS.map(f => {
    const isActive = S.faction === f.id;
    const r = parseInt(f.color.slice(1, 3), 16);
    const g = parseInt(f.color.slice(3, 5), 16);
    const b = parseInt(f.color.slice(5, 7), 16);
    const rgb = `${r},${g},${b}`;

    const factionThemes = Object.entries(THEMES).filter(([key]) => f.themes.includes(key));

    const themesHTML = factionThemes.map(([key, theme]) => {
      const owned = S.inventory.themes.includes(key);
      const isEquipped = S.theme === key;
      const canAfford = S.gold >= (theme.price || 0);
      const swatches = theme.colors ? Object.values(theme.colors).slice(0, 6) : [];

      let actionBtn = '';
      if (isEquipped) {
        actionBtn = `<span style="font-size:9px;color:${f.color};letter-spacing:.06em">EQUIPPED</span>`;
      } else if (owned) {
        actionBtn = `<button onclick="setTheme('${key}')" style="font-size:9px;padding:5px 12px;border-radius:5px;cursor:pointer;font-family:inherit;background:rgba(${rgb},0.12);color:${f.color};border:0.5px solid rgba(${rgb},0.3)">EQUIP</button>`;
      } else if (theme.price === 0) {
        actionBtn = `<button onclick="buyTheme('${key}')" style="font-size:9px;padding:5px 12px;border-radius:5px;cursor:pointer;font-family:inherit;background:rgba(${rgb},0.12);color:${f.color};border:0.5px solid rgba(${rgb},0.3)">FREE</button>`;
      } else {
        actionBtn = `<button onclick="buyTheme('${key}')" style="font-size:9px;padding:5px 12px;border-radius:5px;cursor:pointer;font-family:inherit;background:${canAfford ? `rgba(${rgb},0.12)` : 'var(--s2)'};color:${canAfford ? f.color : 'var(--dim)'};border:0.5px solid ${canAfford ? `rgba(${rgb},0.3)` : 'var(--border2)'}">${theme.price} GOLD</button>`;
      }

      return `
      <div style="display:flex;align-items:center;justify-content:space-between;
        padding:10px 12px;border-radius:8px;margin-bottom:6px;
        background:${isEquipped ? `rgba(${rgb},0.08)` : 'var(--s3)'};
        border:0.5px solid ${isEquipped ? `rgba(${rgb},0.4)` : 'var(--border2)'}">
        <div style="display:flex;align-items:center;gap:10px">
          <div style="display:flex;gap:3px">
            ${swatches.map(c => `<div style="width:10px;height:10px;border-radius:50%;background:${c}"></div>`).join('')}
          </div>
          <div>
            <div style="font-size:11px;font-weight:600;color:${isEquipped ? f.color : 'var(--text)'};letter-spacing:.08em">${theme.name || key.toUpperCase()}</div>
            ${isEquipped ? `<div style="font-size:9px;color:${f.color}">✓ ACTIVE</div>` : ''}
          </div>
        </div>
        ${actionBtn}
      </div>`;
    }).join('');

    return `
    <div style="border:0.5px solid ${isActive ? f.color : 'var(--border2)'};border-radius:8px;overflow:hidden;margin-bottom:8px;
      ${isActive ? `box-shadow:0 0 12px rgba(${rgb},0.12)` : ''}">

      <div onclick="toggleFaction('${f.id}')"
        style="display:flex;align-items:center;justify-content:space-between;
        padding:10px 14px;cursor:pointer;
        background:${isActive ? `rgba(${rgb},0.06)` : 'var(--s2)'};
        user-select:none">
        <div style="display:flex;align-items:center;gap:10px">
          <span id="faction-chevron-${f.id}" style="color:${isActive ? f.color : 'var(--muted)'};font-size:11px">▸</span>
          <span style="font-size:18px">${f.icon}</span>
          <span style="font-size:12px;font-weight:700;color:${isActive ? f.color : 'var(--text)'};letter-spacing:.1em">${f.name}</span>
          ${isActive ? `<span style="font-size:8px;padding:2px 7px;border-radius:4px;background:rgba(${rgb},0.12);color:${f.color};letter-spacing:.08em">✓ ACTIVE</span>` : ''}
        </div>
        <span style="font-size:10px;color:var(--dim)">${factionThemes.length} themes</span>
      </div>

      <div id="faction-content-${f.id}" style="display:none;padding:12px 14px;border-top:0.5px solid ${isActive ? `rgba(${rgb},0.2)` : 'var(--border2)'}">
        <div style="font-size:10px;color:var(--muted);margin-bottom:12px;line-height:1.6">${f.desc}</div>
        ${themesHTML}
        <div style="display:flex;justify-content:flex-end;margin-top:10px">
          <button onclick="selectFaction('${f.id}')"
            style="font-size:10px;padding:6px 16px;border-radius:6px;cursor:pointer;font-family:inherit;letter-spacing:.08em;font-weight:600;
            background:${isActive ? 'transparent' : `rgba(${rgb},0.12)`};
            color:${isActive ? 'var(--dim)' : f.color};
            border:1px solid ${isActive ? 'var(--border2)' : `rgba(${rgb},0.4)`}">
            ${isActive ? 'LEAVE FACTION' : 'JOIN FACTION'}
          </button>
        </div>
      </div>
    </div>`;
  }).join('')}
</div>`;
    factionsEl.innerHTML = factionsHTML;
  }

  cleanExpiredBoosts();
  const boostList = document.getElementById('boost-list');
  document.getElementById('boost-count').textContent = S.boosts.length;
  if (!S.boosts.length) {
    boostList.innerHTML = '<div style="font-size:11px;color:var(--muted);padding:.5rem 0">No active boosts. Buy a potion below to power up.</div>';
  } else {
    boostList.innerHTML = S.boosts
      .map((b) => {
        const left = Math.max(0, Math.round((b.expiresAt - Date.now()) / 60000));
        return `<div style="display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:0.5px solid var(--border2)">
        <div><span style="font-size:12px;color:var(--green)">⚡ ${escapeHtml(b.name)}</span><div style="font-size:10px;color:var(--muted)">${left} min left</div></div>
        <div style="font-size:11px;color:var(--purple);font-weight:500">${b.mult}× XP</div>
      </div>`;
      })
      .join('');
  }


  document.getElementById('shop-potions').innerHTML = POTIONS.map(
    (p) =>
      `
    <div style="background:var(--s2);border:0.5px solid var(--border2);border-radius:10px;padding:12px">
      <div style="font-size:20px;margin-bottom:6px">${p.icon}</div>
      <div style="font-size:11px;font-weight:500">${p.name}</div>
      <div style="font-size:10px;color:var(--muted);margin:4px 0 10px">${p.desc}</div>
      <button class="btn btn-primary" style="width:100%;font-size:9px" onclick="buyPotion('${p.id}')" ${
        S.gold < p.price ? 'disabled style="opacity:.4;cursor:not-allowed"' : ''
      }>${p.price} GOLD</button>
    </div>`
  ).join('');

  const xpBoosts = S.boosts.filter((b) => b.type === 'xp');
  if (xpBoosts.length) {
    document.getElementById('top-boost').style.display = 'block';
    document.getElementById('top-boost-mult').textContent = getBoostMultiplier() + 'x';
  } else {
    document.getElementById('top-boost').style.display = 'none';
  }

  // Rune section
  const ownedRunes = S.runes || [];
  const activeCount = ownedRunes.filter(r => r.active).length;
  const runeCountEl = document.getElementById('rune-count');
  if (runeCountEl) runeCountEl.textContent = activeCount + '/5 active';
  const shopRunes = document.getElementById('shop-runes');
  if (shopRunes) {
    shopRunes.innerHTML = RUNES.map(rune => {
      const owned = ownedRunes.filter(r => r.runeId === rune.id);
      const activeOne = owned.find(r => r.active);
      const inactiveOne = owned.find(r => !r.active);
      let action = '';
      if (activeOne) {
        action = `<div style="margin-top:8px">
          <div style="font-size:9px;color:var(--green);margin-bottom:4px">✓ ACTIVE</div>
          <button class="btn btn-ghost" style="font-size:9px;padding:3px 10px;width:100%" onclick="deactivateRune('${activeOne.id}')">DEACTIVATE</button>
        </div>`;
      } else if (inactiveOne) {
        action = `<div style="margin-top:8px">
          ${owned.length > 1 ? `<div style="font-size:9px;color:var(--muted);margin-bottom:3px">${owned.length} owned</div>` : ''}
          ${activeCount < 5
            ? `<button class="btn btn-primary" style="font-size:9px;padding:3px 10px;width:100%" onclick="activateRune('${inactiveOne.id}')">ACTIVATE</button>`
            : `<div style="font-size:9px;color:var(--dim)">Max 5 active</div>`}
        </div>`;
      } else {
        action = `<button class="btn btn-primary" style="width:100%;font-size:9px;margin-top:8px${S.gold < rune.price ? ';opacity:.4;cursor:not-allowed' : ''}" onclick="buyRune('${rune.id}')">${rune.price} GOLD</button>`;
      }
      return `<div class="rune-card${activeOne ? ' active-rune' : ''}">
        <div style="font-size:24px;margin-bottom:5px">${rune.icon}</div>
        <div style="font-size:11px;font-weight:500">${rune.name}</div>
        <div style="font-size:10px;color:var(--muted);margin:4px 0">${rune.desc}</div>
        ${action}
      </div>`;
    }).join('');
  }

  const shopCustoms = document.getElementById('shop-customs');
  if (shopCustoms) {
    const owned = S.inventory.customs || [];
    shopCustoms.innerHTML = CUSTOMS.map(c => {
      const isOwned = owned.includes(c.id) || c.price === 0;
      const isActive = c.id === 'custom_color'
        ? true
        : owned.includes(c.id + '_active');
      let action = '';
      if (c.id === 'custom_color') {
        action = `<div style="margin-top:8px;display:flex;align-items:center;gap:8px">
          <input type="color" value="${S.customColor || '#4a9eff'}" onchange="applyCustomColor(this.value)"
            style="width:36px;height:28px;border:none;background:none;cursor:pointer;border-radius:4px;padding:0">
          <span style="font-size:9px;color:var(--muted)">Pick accent</span>
        </div>`;
      } else if (isOwned) {
        const activeNow = S.inventory.customs && S.inventory.customs.includes(c.id + '_on');
        action = activeNow
          ? `<button class="btn btn-ghost" style="width:100%;font-size:9px;margin-top:8px" onclick="toggleCustom('${c.id}',false)">DISABLE</button>`
          : `<button class="btn btn-primary" style="width:100%;font-size:9px;margin-top:8px" onclick="toggleCustom('${c.id}',true)">ENABLE</button>`;
      } else {
        action = `<button class="btn btn-primary" style="width:100%;font-size:9px;margin-top:8px${S.gold < c.price ? ';opacity:.4;cursor:not-allowed' : ''}" onclick="buyCustom('${c.id}')">${c.price} GOLD</button>`;
      }
      return `<div style="background:var(--s2);border:0.5px solid var(--border2);border-radius:10px;padding:12px">
        <div style="font-size:11px;font-weight:500">${c.name}</div>
        <div style="font-size:10px;color:var(--muted);margin:4px 0 2px">${c.desc}</div>
        ${action}
      </div>`;
    }).join('');
  }
}

function applyCustomColor(hex) {
  S.customColor = hex;
  if (!isMinimal()) document.documentElement.style.setProperty('--blue', hex);
  save();
}

function renderAvatarShop() {
  const grid = document.getElementById('avatar-shop-grid');
  if (!grid) return;
  const owned = new Set(S.inventory.avatarItems || []);
  grid.innerHTML = AVATAR_ITEMS.map(item => {
    const equipped = S.character?.equipped?.[item.slot] === item.id;
    let action;
    if (equipped) action = `<button class="btn btn-ghost" style="width:100%;font-size:9px" onclick="unequipAvatarItem('${item.slot}')">UNEQUIP</button>`;
    else if (owned.has(item.id)) action = `<button class="btn btn-primary" style="width:100%;font-size:9px" onclick="equipAvatarItem('${item.id}')">EQUIP</button>`;
    else action = `<button class="btn btn-primary" style="width:100%;font-size:9px" onclick="buyAvatarItem('${item.id}')" ${S.gold < item.price ? 'disabled' : ''}>${item.price} GOLD</button>`;
    return `<div class="avatar-shop-item">
      <div class="avatar-shop-preview">${item.icon}</div>
      <div style="font-size:11px;font-weight:600">${escapeHtml(item.name)}</div>
      <div style="font-size:9px;color:var(--muted);line-height:1.5;margin:5px 0 10px">${escapeHtml(item.desc)}</div>
      ${action}
    </div>`;
  }).join('');
}

function buyAvatarItem(id) {
  const item = AVATAR_ITEMS.find(candidate => candidate.id === id);
  if (!item || (S.inventory.avatarItems || []).includes(id)) return;
  if (S.gold < item.price) { toast('Not enough gold', 'ach'); return; }
  S.gold -= item.price;
  S.inventory.avatarItems.push(id);
  S.character.equipped[item.slot] = id;
  save();
  renderAvatarShop();
  renderPixelCharacter();
  renderTopBar();
  toast(`${item.name} equipped`, 'lvl');
}

function equipAvatarItem(id) {
  const item = AVATAR_ITEMS.find(candidate => candidate.id === id);
  if (!item || !(S.inventory.avatarItems || []).includes(id)) return;
  S.character.equipped[item.slot] = id;
  save();
  renderAvatarShop();
  renderPixelCharacter();
}

function unequipAvatarItem(slot) {
  if (!['accessory', 'aura'].includes(slot)) return;
  S.character.equipped[slot] = null;
  save();
  renderAvatarShop();
  renderPixelCharacter();
}

function buyCustom(id) {
  const c = CUSTOMS.find(x => x.id === id);
  if (!c || c.price === 0) return;
  if (S.gold < c.price) { toast('Not enough gold', 'ach'); return; }
  S.gold -= c.price;
  if (!S.inventory.customs) S.inventory.customs = [];
  S.inventory.customs.push(id);
  toast(`${c.name} unlocked!`, 'lvl');
  save();
  renderShop();
  renderTopBar();
}

function toggleCustom(id, enable) {
  if (!S.inventory.customs) S.inventory.customs = [];
  const key = id + '_on';
  if (enable) {
    if (!S.inventory.customs.includes(key)) S.inventory.customs.push(key);
    applyCosmetic(id, true);
  } else {
    S.inventory.customs = S.inventory.customs.filter(x => x !== key);
    applyCosmetic(id, false);
  }
  save();
  renderShop();
  renderAll();
}

function applyCosmetic(id, on) {
  if (on && isMinimal()) on = false;
  if (id === 'avatar_glow') {
    document.getElementById('char-avatar').style.boxShadow = on
      ? '0 0 12px 3px var(--blue)' : '';
  } else if (id === 'rainbow_xpbar') {
    const fill = document.getElementById('xpbar-fill');
    if (fill) fill.style.background = on
      ? 'linear-gradient(90deg,#4a9eff,#8b7fff,#1fd68a,#f5a623,#ff5555)' : '';
  } else if (id === 'bold_stats') {
    document.querySelectorAll('.sbar-fill').forEach(el => {
      el.style.height = on ? '7px' : '';
      el.style.filter = on ? 'brightness(1.3)' : '';
    });
  }
}

function restoreCosmetics() {
  (S.inventory.customs || []).forEach(key => {
    if (key.endsWith('_on')) applyCosmetic(key.slice(0, -3), true);
  });
}

function buyTheme(id) {
  const t = THEMES[id];
  if (!t || S.inventory.themes.includes(id)) return;
  if (S.gold < t.price) {
    toast('Not enough gold', 'ach');
    return;
  }
  S.gold -= t.price;
  S.inventory.themes.push(id);
  applyTheme(id);
  toast(`Theme acquired: ${t.name}`, 'lvl');
  renderAll();
}

function setTheme(id) {
  applyTheme(id);
  toast(`Equipped: ${THEMES[id].name}`, 'xp');
  renderAll();
}

function applyTheme(themeId) {
  const t = THEMES[themeId];
  if (!t) return;
  S.theme = themeId;
  const r = document.documentElement;
  ['--s1','--s2','--s3','--bg','--border','--border2','--text','--muted','--dim'].forEach(v => r.style.removeProperty(v));
  r.style.setProperty('--blue', t.colors.blue);
  r.style.setProperty('--purple', t.colors.purple);
  r.style.setProperty('--green', t.colors.green);
  r.style.setProperty('--amber', t.colors.amber);
  r.style.setProperty('--red', t.colors.red);
  r.style.setProperty('--pink', t.colors.pink);
  if (t.vars) Object.entries(t.vars).forEach(([k, v]) => r.style.setProperty(k, v));
  save();
  if (isMinimal()) { applyMinimalVisuals(); return; }
  document.body.setAttribute('data-theme', themeId);
  initBgAnimation();
  applyAxiomEffects();
  applyPhantomEffects();
}

// ─── DISPLAY MODE (CYBER / MINIMALIST) ───────────────────────────────────────
// Minimalist mode only changes what is shown — no game data is touched.
// Three minimalist palettes, selectable in Settings. Each carries the full
// variable set plus --accent-soft (tint backgrounds) and --shadow-rgb
// (shadow base color) so the CSS never hardcodes an accent.
const MINIMAL_THEMES = {
  warm: {
    name: 'Warm Paper',
    vars: {
      '--bg': '#f6f3ed', '--s1': '#ffffff', '--s2': '#f6f3ed', '--s3': '#ede9e0',
      '--border': 'rgba(28,25,23,0.12)', '--border2': 'rgba(28,25,23,0.07)',
      '--text': '#1f1d1a', '--muted': '#675f56', '--dim': '#756d63',
      '--blue': '#9f4a20', '--purple': '#7a5735', '--green': '#337849',
      '--amber': '#7e5d16', '--red': '#9b3f3f', '--pink': '#874b61',
      '--accent-soft': 'rgba(159,74,32,0.1)', '--shadow-rgb': '48,38,28',
    },
  },
  mono: {
    name: 'Mono',
    vars: {
      '--bg': '#fafafa', '--s1': '#ffffff', '--s2': '#f4f4f5', '--s3': '#ebebed',
      '--border': 'rgba(9,9,11,0.13)', '--border2': 'rgba(9,9,11,0.07)',
      '--text': '#18181b', '--muted': '#55555c', '--dim': '#6b6b74',
      '--blue': '#18181b', '--purple': '#52525b', '--green': '#2f7d4f',
      '--amber': '#82661a', '--red': '#a13b3b', '--pink': '#7d5266',
      '--accent-soft': 'rgba(9,9,11,0.06)', '--shadow-rgb': '9,9,11',
    },
  },
  sage: {
    name: 'Sage',
    vars: {
      '--bg': '#f2f5f0', '--s1': '#ffffff', '--s2': '#eef2ea', '--s3': '#e3eadd',
      '--border': 'rgba(24,36,26,0.13)', '--border2': 'rgba(24,36,26,0.07)',
      '--text': '#1d2620', '--muted': '#576457', '--dim': '#6b7a6c',
      '--blue': '#39704f', '--purple': '#5b6f5e', '--green': '#39704f',
      '--amber': '#7c681f', '--red': '#9b4444', '--pink': '#7c5870',
      '--accent-soft': 'rgba(57,112,79,0.1)', '--shadow-rgb': '24,38,28',
    },
  },
};

function minimalThemeId() {
  return S && MINIMAL_THEMES[S.minimalTheme] ? S.minimalTheme : 'warm';
}

function minimalThemeVars() {
  return MINIMAL_THEMES[minimalThemeId()].vars;
}

function setMinimalTheme(id) {
  if (!MINIMAL_THEMES[id] || !S) return;
  if (S.minimalTheme === id) return;
  S.minimalTheme = id;
  save();
  if (isFocusMode()) applyMinimalVisuals();
  renderSettings();
  toast(`${MINIMAL_THEMES[id].name} palette selected`, 'xp');
}

function isFocusMode() {
  return !!(S && (S.experienceMode === 'focus' || S.displayMode === 'minimal'));
}

function isMinimal() {
  return isFocusMode();
}

function applyMinimalVisuals() {
  const r = document.documentElement;
  document.body.classList.add('minimal-mode');
  document.body.removeAttribute('data-theme');
  document.body.setAttribute('data-minimal-theme', minimalThemeId());
  Object.entries(minimalThemeVars()).forEach(([k, v]) => r.style.setProperty(k, v));
  stopBgAnimation();
  document.body.classList.remove('axiom-active');
  stopAxiomEffects();
  stopPhantomEffects();
  CUSTOMS.forEach(c => { if (c.type === 'cosmetic') applyCosmetic(c.id, false); });
}

function applyDisplayMode() {
  if (isFocusMode()) {
    applyMinimalVisuals();
  } else {
    document.body.classList.remove('minimal-mode');
    document.body.removeAttribute('data-minimal-theme');
    applyTheme(S.theme);
    if (S.customColor) document.documentElement.style.setProperty('--blue', S.customColor);
    restoreCosmetics();
  }
}

function pauseGameBoosts() {
  const now = Date.now();
  (S.boosts || []).forEach(boost => {
    if (!boost.paused && boost.expiresAt > now) {
      boost.remainingMs = boost.expiresAt - now;
      boost.paused = true;
    }
  });
}

function resumeGameBoosts() {
  const now = Date.now();
  (S.boosts || []).forEach(boost => {
    if (boost.paused) {
      boost.expiresAt = now + clampNumber(boost.remainingMs, 0, 7 * 86400000, 0);
      boost.paused = false;
      delete boost.remainingMs;
    }
  });
}

function setExperienceMode(mode) {
  const next = mode === 'focus' ? 'focus' : 'adventure';
  if (S.experienceMode === next) return;
  if (next === 'focus') { pauseGameBoosts(); resetAvatarMotion(true); }
  else resumeGameBoosts();
  S.experienceMode = next;
  S.displayMode = next === 'focus' ? 'minimal' : 'cyber';
  save();
  applyDisplayMode();
  if (next === 'focus' && GAME_ONLY_PAGES.has(currentTab)) {
    currentTab = 'home';
    setTab('home', document.querySelector('.nav-btn[data-page="home"]'));
  }
  renderAll();
  toast(next === 'focus'
    ? 'Focus Mode is on. Adventure progress is hidden, not deleted.'
    : 'Adventure Mode is back. Your game progress is ready.', 'lvl');
}

function setDisplayMode(mode) {
  setExperienceMode(mode === 'minimal' || mode === 'focus' ? 'focus' : 'adventure');
}

// Home greeting card, shown only in minimalist mode. Uses gentle progress
// framing (habits left today, streak) to nudge without gamified noise.
// Completion messages rotate daily so finishing never feels canned.
const MIN_DONE_MESSAGES = [
  'Everything done. Enjoy the rest of your day.',
  'All clear. Well earned.',
  'Done for today — rest counts too.',
  'That was all of it. See you tomorrow.',
  'Complete. Small days like this add up.',
];

function renderMinimalHero() {
  const el = document.getElementById('min-hero');
  if (!el) return;
  if (!isFocusMode()) { el.style.display = 'none'; return; }
  const h = new Date().getHours();
  const greet = h < 5 ? 'Good night' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening';
  const t = today();
  const activeHabits = S.habits.filter(habit => habit.active !== false);
  const todayTasks = S.weekPlan[getTodayShort()] || [];
  const done = activeHabits.filter(habit => habit.dates.includes(t)).length + todayTasks.filter(task => task.done).length;
  const total = activeHabits.length + todayTasks.length;
  const left = total - done;
  const pct = total ? Math.round((done / total) * 100) : 0;
  const allDone = total > 0 && left === 0;
  let msg;
  if (total === 0) msg = 'Choose one small action to begin your day.';
  else if (done === 0) msg = `${total} action${total > 1 ? 's' : ''} today. Start with the easiest one.`;
  else if (left === 1) msg = 'Just 1 left — finish strong.';
  else if (left > 0) msg = `${left} actions left. You're ${pct}% there.`;
  else msg = MIN_DONE_MESSAGES[parseInt(t.replace(/-/g, ''), 10) % MIN_DONE_MESSAGES.length];
  const dateStr = new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  const progress = !total ? '' : total <= 14
    ? `<div class="min-seg-bar" role="progressbar" aria-label="Today's actions" aria-valuemin="0" aria-valuemax="${total}" aria-valuenow="${done}">${Array.from({ length: total }, (_, i) => `<span class="min-seg${i < done ? ' filled' : ''}"></span>`).join('')}</div>`
    : `<div class="sbar" style="height:8px;border-radius:4px;flex:1" role="progressbar" aria-label="Today's actions" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><div class="sbar-fill" style="width:${pct}%;background:var(--green);border-radius:4px"></div></div>`;
  el.style.display = 'block';
  el.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap">
      <div>
        <div class="min-hero-date">${dateStr}</div>
        <div class="min-hero-title">${greet}, ${escapeHtml(S.name)}</div>
        <div class="min-hero-msg${allDone ? ' done' : ''}">${allDone ? '&#10003; ' : ''}${msg}</div>
      </div>
      ${S.streak > 0 ? `<div class="min-streak-chip" title="Active-day rhythm"><span class="min-streak-dot"></span>${S.streak} active day${S.streak === 1 ? '' : 's'}</div>` : ''}
    </div>
    ${total ? `<div style="margin-top:18px;display:flex;align-items:center;gap:12px">${progress}<span class="min-hero-count">${done}/${total}</span></div>` : ''}`;
  if (allDone) celebrateMinimalDone();
}

// One gentle confetti burst the first time the day's list is completed.
// Persisted per-day so re-toggling a task can't replay it (peak-end effect).
function celebrateMinimalDone() {
  const t = today();
  if (S.lastAllDoneDate === t) return;
  S.lastAllDoneDate = t;
  save();
  if (reduceMotion()) return;
  const hero = document.getElementById('min-hero');
  if (!hero) return;
  const burst = document.createElement('div');
  burst.className = 'min-confetti';
  burst.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < 16; i++) {
    const piece = document.createElement('span');
    piece.className = 'min-confetti-piece c' + (i % 4);
    piece.style.setProperty('--tx', (Math.random() * 220 - 110).toFixed(0) + 'px');
    piece.style.setProperty('--rot', (Math.random() * 540 - 270).toFixed(0) + 'deg');
    piece.style.animationDelay = (Math.random() * 0.12).toFixed(2) + 's';
    burst.appendChild(piece);
  }
  hero.appendChild(burst);
  setTimeout(() => burst.remove(), 1400);
}

function buyPotion(id) {
  const p = POTIONS.find((x) => x.id === id);
  if (!p) {
    toast('Potion not found', 'ach');
    return;
  }
  if (S.gold < p.price) {
    toast('Not enough gold ⚠', 'ach');
    return;
  }
  S.gold -= p.price;
  if (p.type === 'xp') {
    S.boosts.push({ id: nanoid(), name: p.name, type: 'xp', mult: p.mult, expiresAt: Date.now() + p.duration });
    toast(`⚡ ${p.name} activated!`, 'lvl');
  } else if (p.type === 'heal') {
    S.stats = { hp: 100, focus: 100, energy: 100, social: 100, finance: 100 };
    toast('❤ All stats restored to 100!', 'lvl');
  } else if (p.type === 'cleanse') {
    S.debuffs = [];
    toast('✦ All debuffs cleared!', 'lvl');
  }
  save();
  renderAll();
}

// ─── SETTINGS ────────────────────────────────────────────────────────────────
function renderSettings() {
  renderAccountSettings();
  renderMigrationSnapshots();
  refreshBackgroundPrefsUI();
  const nameInput = document.getElementById('set-name');
  if (nameInput && document.activeElement !== nameInput && nameInput.dataset.dirty !== 'true') {
    nameInput.value = S.name;
  }
  document.getElementById('set-class').value = S.cls;
  document.getElementById('set-focus').value = S.focusArea || '';
  document.getElementById('last-saved').textContent = new Date().toLocaleString();
  const av = document.getElementById('avatar-preview');
  if (av) {
    if (S.avatar) {
      av.innerHTML = `<img src="${S.avatar}" alt="avatar" style="width:100%;height:100%;object-fit:cover;border-radius:50%">`;
    } else {
      av.innerHTML = S.name.charAt(0).toUpperCase();
    }
  }
  const removeBtn = document.getElementById('remove-avatar-btn');
  if (removeBtn) removeBtn.style.display = S.avatar ? 'inline-block' : 'none';
  const adventureOpt = document.getElementById('mode-opt-adventure');
  const focusOpt = document.getElementById('mode-opt-focus');
  if (adventureOpt && focusOpt) {
    adventureOpt.classList.toggle('selected', !isFocusMode());
    focusOpt.classList.toggle('selected', isFocusMode());
    adventureOpt.setAttribute('aria-pressed', String(!isFocusMode()));
    focusOpt.setAttribute('aria-pressed', String(isFocusMode()));
  }
  document.querySelectorAll('#minimal-palette-options .palette-option').forEach(option => {
    const selected = option.dataset.palette === minimalThemeId();
    option.classList.toggle('selected', selected);
    option.setAttribute('aria-pressed', String(selected));
  });
  const sfx = document.getElementById('set-sfx-enabled');
  if (sfx) sfx.checked = S.preferences?.sfxEnabled !== false;
  const reminders = S.preferences?.reminders;
  const remEnabled = document.getElementById('set-reminder-enabled');
  const remTime = document.getElementById('set-reminder-time');
  const remStreak = document.getElementById('set-streak-guard');
  if (remEnabled && reminders) {
    remEnabled.checked = reminders.enabled !== false;
    if (remTime && document.activeElement !== remTime) remTime.value = reminders.time || defaultReminderTime();
    if (remStreak) remStreak.checked = reminders.streakGuard !== false;
    if (remTime) remTime.disabled = !remEnabled.checked;
    if (remStreak) remStreak.disabled = !remEnabled.checked;
  }
  const presentation = S.character?.presentation === 'feminine' ? 'feminine' : 'masculine';
  document.querySelectorAll('#settings-avatar-options .avatar-style-option').forEach(option => {
    const selected = option.dataset.presentation === presentation;
    option.classList.toggle('selected', selected);
    option.setAttribute('aria-pressed', String(selected));
  });
  renderTutorSettings();
}

function setSoundEffects(enabled) {
  S.preferences = S.preferences || {};
  S.preferences.sfxEnabled = !!enabled;
  save();
  if (enabled && !isFocusMode()) playNavigationSfx(1);
}

// ─── REMINDERS ────────────────────────────────────────────────────────────────
// Fires only while the app is running (no background service). The default
// time follows the check-in rhythm chosen during onboarding.
function defaultReminderTime() {
  const schedule = S?.onboarding?.schedule;
  if (schedule === 'morning') return '08:00';
  if (schedule === 'workday') return '12:30';
  if (schedule === 'evening') return '19:00';
  return '10:00';
}

function getTodayActionCounts() {
  const t = today();
  const activeHabits = S.habits.filter(habit => habit.active !== false);
  const todayTasks = S.weekPlan[getTodayShort()] || [];
  const done = activeHabits.filter(habit => habit.dates.includes(t)).length + todayTasks.filter(task => task.done).length;
  return { done, total: activeHabits.length + todayTasks.length };
}

async function sendKairoNotification(title, body) {
  if (window.electron?.notify) {
    try {
      const result = await window.electron.notify({ title, body });
      return result?.success === true;
    } catch { return false; }
  }
  try {
    if ('Notification' in window && Notification.permission === 'granted') {
      new Notification(title, { body });
      return true;
    }
  } catch { return false; }
  return false;
}

let reminderCheckInProgress = false;

async function maybeFireReminders() {
  if (reminderCheckInProgress || !S?.setupDone) return;
  const reminders = S.preferences?.reminders;
  if (!reminders?.enabled) return;
  reminderCheckInProgress = true;
  try {
    const t = today();
    const now = new Date();
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    const [hour, minute] = (reminders.time || '10:00').split(':').map(Number);
    const dailyDue = S.lastReminderDate !== t && nowMinutes >= hour * 60 + minute;
    const streakDue = reminders.streakGuard && S.streak > 0
      && S.lastStreakWarnDate !== t && nowMinutes >= 20 * 60;
    if (!dailyDue && !streakDue) return;

    // Being in the app counts as seeing the check-in; do not nudge again later.
    if (document.hasFocus()) {
      if (dailyDue) S.lastReminderDate = t;
      if (streakDue) S.lastStreakWarnDate = t;
      save();
      return;
    }

    const { done, total } = getTodayActionCounts();
    const dailyNeedsNudge = dailyDue && total > 0 && done < total;
    const streakNeedsNudge = streakDue && !(S.activityDates || []).includes(t);
    let changed = false;
    if (dailyDue && !dailyNeedsNudge) { S.lastReminderDate = t; changed = true; }
    if (streakDue && !streakNeedsNudge) { S.lastStreakWarnDate = t; changed = true; }
    if (changed) save();

    // At/after 8 PM, one streak message covers both due reminders so Windows
    // never receives two Kairo notifications from the same check.
    let body = '';
    if (streakNeedsNudge) {
      body = `Your ${S.streak}-day rhythm needs one small action today.`;
    } else if (dailyNeedsNudge) {
      const left = total - done;
      body = done === 0
        ? `${total} action${total > 1 ? 's' : ''} planned today. Start with the easiest one.`
        : `${left} action${left > 1 ? 's' : ''} left today — a small step counts.`;
    }
    if (!body) return;

    const delivered = await sendKairoNotification('Kairo', body);
    if (!delivered) return;
    if (dailyNeedsNudge) S.lastReminderDate = t;
    if (streakNeedsNudge) {
      S.lastStreakWarnDate = t;
      if (dailyNeedsNudge) S.lastReminderDate = t;
    }
    save();
  } finally {
    reminderCheckInProgress = false;
  }
}

async function setReminderPrefs() {
  const enabled = document.getElementById('set-reminder-enabled');
  const time = document.getElementById('set-reminder-time');
  const streakGuard = document.getElementById('set-streak-guard');
  if (!enabled || !time || !streakGuard) return;
  if (enabled.checked && !window.electron?.notify) {
    if (!('Notification' in window)) {
      enabled.checked = false;
      toast('Notifications are not supported in this browser', 'ach');
    } else if (Notification.permission !== 'granted') {
      try {
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
          enabled.checked = false;
          toast('Notification permission was not granted', 'ach');
        }
      } catch {
        enabled.checked = false;
        toast('Could not request notification permission', 'ach');
      }
    }
  }
  S.preferences = S.preferences || {};
  S.preferences.reminders = {
    enabled: enabled.checked,
    time: /^([01]\d|2[0-3]):[0-5]\d$/.test(time.value) ? time.value : defaultReminderTime(),
    streakGuard: streakGuard.checked,
  };
  save();
  renderSettings();
  toast(enabled.checked ? `Reminder set for ${S.preferences.reminders.time}` : 'Reminders turned off', 'xp');
}

// ─── CLOUD SYNC STATUS (renderer side) ───────────────────────────────────────
let cloudSyncState = { status: 'idle', lastSyncedAt: '', lastError: '', pending: false };
let cloudErrorToastShown = false;

function renderCloudSyncLine() {
  const line = document.getElementById('cloud-sync-line');
  const chip = document.getElementById('top-cloud-sync');
  if (!currentAuthUser || !window.electron?.retryCloudSync) {
    if (line) line.style.display = 'none';
    if (chip) chip.style.display = 'none';
    cloudErrorToastShown = false;
    return;
  }
  const st = cloudSyncState.status;
  let lineText = '✓ Backup & Sync active';
  let chipText = 'BACKUP READY';
  let tone = 'synced';
  if (st === 'syncing') {
    lineText = 'Syncing to cloud…';
    chipText = 'SYNCING…';
    tone = 'pending';
  } else if (st === 'error') {
    lineText = '⚠ Not synced — tap to try again';
    chipText = '⚠ NOT SYNCED';
    tone = 'error';
  } else if (cloudSyncState.pending) {
    lineText = 'Waiting to sync your latest changes…';
    chipText = 'SYNC PENDING';
    tone = 'pending';
  } else if (cloudSyncState.lastSyncedAt) {
    const when = new Date(cloudSyncState.lastSyncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    lineText = `✓ Backed up at ${when}`;
    chipText = `✓ ${when}`;
  }
  if (line) {
    line.style.display = 'block';
    line.textContent = lineText;
    line.style.color = tone === 'error' ? 'var(--red)' : tone === 'pending' ? 'var(--amber)' : 'var(--green)';
    line.style.cursor = tone === 'error' ? 'pointer' : 'default';
    line.title = tone === 'error' ? (cloudSyncState.lastError || 'Cloud backup failed') : '';
  }
  if (chip) {
    chip.style.display = 'inline-flex';
    chip.textContent = chipText;
    chip.classList.toggle('is-error', tone === 'error');
    chip.classList.toggle('is-pending', tone === 'pending');
    chip.classList.toggle('is-synced', tone === 'synced');
    chip.disabled = tone !== 'error';
    chip.title = tone === 'error' ? (cloudSyncState.lastError || 'Tap to retry cloud backup') : lineText;
  }
}

async function retryCloudSyncNow() {
  if (cloudSyncState.status !== 'error') return;
  if (!window.electron?.retryCloudSync) return;
  const result = await window.electron.retryCloudSync();
  if (!result?.success) toast(result?.error || 'Could not retry cloud backup', 'ach');
}

async function pullCloudSyncStatus() {
  if (!window.electron?.getCloudSyncStatus) return;
  try {
    const status = await window.electron.getCloudSyncStatus();
    if (status?.success) {
      cloudSyncState = { ...cloudSyncState, ...status };
      renderCloudSyncLine();
    }
  } catch {}
}

if (window.electron?.onCloudSyncStatus) {
  window.electron.onCloudSyncStatus(status => {
    cloudSyncState = status || cloudSyncState;
    if (currentAuthUser && cloudSyncState.status === 'error') {
      if (!cloudErrorToastShown) {
        cloudErrorToastShown = true;
        toast('Cloud backup is offline. Your changes are saved on this device and will sync when reconnected.', 'ach');
      }
    } else if (cloudSyncState.status === 'synced') {
      cloudErrorToastShown = false;
    }
    renderCloudSyncLine();
  });
  window.addEventListener('online', () => {
    if (cloudSyncState.status === 'error' && window.electron?.retryCloudSync) window.electron.retryCloudSync();
  });
  void pullCloudSyncStatus();
}

// ─── BACKGROUND & STARTUP PREFS (renderer side) ──────────────────────────────
let backgroundPrefsSaving = false;

async function setBackgroundPrefs(source = '') {
  const closeToTray = document.getElementById('set-close-to-tray');
  const launchAtLogin = document.getElementById('set-launch-at-login');
  if (!closeToTray || !launchAtLogin || !window.electron?.setBackgroundPrefs || backgroundPrefsSaving) return;
  if (source === 'startup' && launchAtLogin.checked) closeToTray.checked = true;
  if (source === 'tray' && !closeToTray.checked) launchAtLogin.checked = false;
  backgroundPrefsSaving = true;
  closeToTray.disabled = true;
  launchAtLogin.disabled = true;
  try {
    const result = await window.electron.setBackgroundPrefs({
      closeToTray: closeToTray.checked,
      launchAtLogin: launchAtLogin.checked,
    });
    if (typeof result?.closeToTray === 'boolean') closeToTray.checked = result.closeToTray;
    if (typeof result?.launchAtLogin === 'boolean') launchAtLogin.checked = result.launchAtLogin;
    if (result?.success) {
      toast('Background settings saved', 'xp');
    } else {
      toast(result?.error || 'Could not save background settings', 'ach');
      await refreshBackgroundPrefsUI();
    }
  } catch (error) {
    toast(error?.message || 'Could not save background settings', 'ach');
    await refreshBackgroundPrefsUI();
  } finally {
    backgroundPrefsSaving = false;
    closeToTray.disabled = false;
    launchAtLogin.disabled = false;
  }
}

async function refreshBackgroundPrefsUI() {
  const card = document.getElementById('background-startup-card');
  if (!card) return;
  if (!window.electron?.getBackgroundPrefs) { card.style.display = 'none'; return; }
  card.style.display = 'block';
  let prefs = null;
  try { prefs = await window.electron.getBackgroundPrefs(); } catch {}
  if (!prefs?.success) return;
  const closeToTray = document.getElementById('set-close-to-tray');
  const launchAtLogin = document.getElementById('set-launch-at-login');
  if (closeToTray) closeToTray.checked = prefs.closeToTray === true;
  if (launchAtLogin) launchAtLogin.checked = prefs.launchAtLogin === true;
}

// ─── DELETE ACCOUNT ──────────────────────────────────────────────────────────
function openDeleteAccountModal() {
  if (!currentAuthUser || accountDeletionInProgress) return;
  const input = document.getElementById('delete-confirm-input');
  if (input) input.value = '';
  setDeleteAccountBusy(false);
  updateDeleteConfirmState();
  openModal('delete-account-modal');
}

function closeDeleteAccountModal() {
  if (accountDeletionInProgress) return;
  closeModal('delete-account-modal');
}

function updateDeleteConfirmState() {
  const input = document.getElementById('delete-confirm-input');
  const btn = document.getElementById('delete-account-confirm');
  if (btn && input) btn.disabled = accountDeletionInProgress || input.value.trim().toUpperCase() !== 'DELETE';
}

function setDeleteAccountBusy(busy) {
  const input = document.getElementById('delete-confirm-input');
  const btn = document.getElementById('delete-account-confirm');
  const cancel = document.getElementById('delete-account-cancel');
  if (input) input.disabled = busy;
  if (cancel) cancel.disabled = busy;
  if (btn) btn.textContent = busy ? 'DELETING…' : 'DELETE FOREVER';
  updateDeleteConfirmState();
}

function removeBrowserAccountArtifacts(userId) {
  try { localStorage.removeItem(userStorageKey(userId)); } catch {}
  for (const snapshot of localRecoverySnapshots()) {
    if (snapshot.userId !== userId) continue;
    try { localStorage.removeItem(snapshot.id); } catch {}
  }
}

async function confirmDeleteAccount() {
  if (accountDeletionInProgress) return;
  const input = document.getElementById('delete-confirm-input');
  if (input?.value.trim().toUpperCase() !== 'DELETE') return;
  if (!window.electron?.deleteAccount) {
    toast('Account deletion is not available in this build.', 'ach');
    return;
  }
  const deletedUserId = currentAuthUser?.id;
  if (!deletedUserId) return;

  let completed = false;
  const authContext = captureAuthContext();
  accountDeletionInProgress = true;
  setDeleteAccountBusy(true);
  try {
    const result = await window.electron.deleteAccount('DELETE', deletedUserId);
    if (!result?.success) throw new Error(result?.error || 'Could not delete account');

    // The server deletion has committed. Remove only that account's browser
    // artifacts. A newer session (for example from another web tab) must not
    // be cleared as part of the old account's cleanup.
    removeBrowserAccountArtifacts(deletedUserId);
    let nextUser = null;
    try {
      const status = await window.electron.authStatus?.();
      if (status?.user?.id && status.user.id !== deletedUserId) nextUser = status.user;
    } catch {}

    if (nextUser) {
      currentAuthUser = nextUser;
      accountDeletionInProgress = false;
      closeDeleteAccountModal();
      completed = true;
      await completeAuthenticatedSession(nextUser);
      toast('Previous Kairo account deleted. The newer signed-in account was kept active.', 'lvl');
      if (result.warning) toast(result.warning, 'ach');
      return;
    }

    // authStatus() reported nobody newer, but a sign-in could still have landed
    // during that await. Only strip account markers if we are still account A.
    if (authContextChanged(authContext)) {
      accountDeletionInProgress = false;
      closeDeleteAccountModal();
      completed = true;
      toast('Account deleted. A newer signed-in session was kept active.', 'lvl');
      return;
    }
    localStorage.removeItem('kairo_has_account');
    localStorage.removeItem(ACTIVE_ACCOUNT_KEY);
    currentAuthUser = null;
    handledAuthUserId = '';
    tutorialAutoStartUser = '';
    setActiveStorageUser(null);
    const cleanupGeneration = authTransitionGeneration;
    const guestState = await loadFromDisk(null);
    if (authTransitionGeneration !== cleanupGeneration || currentAuthUser) {
      accountDeletionInProgress = false;
      closeDeleteAccountModal();
      completed = true;
      return;
    }
    S = guestState || loadStateFromStorageKey(PENDING_KEY) || defaultState();
    normalizeStateInPlace();
    returningLogin = false;
    accountDeletionInProgress = false;
    closeDeleteAccountModal();
    if (S.setupDone) {
      document.getElementById('setup').style.display = 'none';
      setSetupBackgroundInert(false);
      initApp();
    } else {
      setupStep = 0;
      document.getElementById('setup').style.display = 'flex';
      if (!restoreOnboardingDraft()) renderSetupStep();
    }
    completed = true;
    toast('Kairo account deleted. Your Google account was not affected.', 'lvl');
    if (result.warning) toast(result.warning, 'ach');
  } catch (error) {
    toast(error?.message || 'Could not delete account', 'ach');
  } finally {
    if (!completed) {
      accountDeletionInProgress = false;
      setDeleteAccountBusy(false);
    }
  }
}

function setCharacterPresentation(presentation) {
  const next = presentation === 'feminine' ? 'feminine' : 'masculine';
  if (S.character?.presentation === next) return;
  const accessory = S.character?.equipped?.accessory || null;
  const aura = S.character?.equipped?.aura || null;
  S.character = defaultCharacter(next);
  S.character.equipped.accessory = accessory;
  S.character.equipped.aura = aura;
  save();
  renderPixelCharacter();
  renderSettings();
  toast(next === 'feminine' ? 'Hair bun character selected' : 'Buzz cut character selected', 'xp');
}

function renderAccountSettings() {
  const name = document.getElementById('account-name');
  const email = document.getElementById('account-email');
  const avatar = document.getElementById('account-avatar');
  const status = document.getElementById('account-sync-status');
  const sync = document.getElementById('account-sync-btn');
  const signout = document.getElementById('account-signout-btn');
  const deleteRow = document.getElementById('account-delete-row');
  if (!name || !email || !avatar || !status || !sync || !signout) return;
  if (!currentAuthUser) {
    name.textContent = 'Local profile';
    email.textContent = 'Saved on this device. Google backup is optional.';
    avatar.textContent = 'K';
    status.textContent = 'LOCAL ONLY';
    status.style.color = 'var(--amber)';
    sync.style.display = 'inline-flex';
    sync.disabled = !authConfigured;
    sync.title = authConfigured ? 'Back up and sync with Google' : 'Cloud backup is currently unavailable';
    signout.style.display = 'none';
    if (deleteRow) deleteRow.style.display = 'none';
    renderCloudSyncLine();
    return;
  }
  name.textContent = currentAuthUser.name || S.name || 'Kairo user';
  email.textContent = currentAuthUser.email || 'Google account';
  status.textContent = 'SYNCED';
  status.style.color = 'var(--green)';
  sync.style.display = 'none';
  signout.style.display = 'inline-flex';
  avatar.textContent = (currentAuthUser.name || currentAuthUser.email || 'K').charAt(0).toUpperCase();
  if (deleteRow) deleteRow.style.display = window.electron?.deleteAccount ? 'block' : 'none';
  renderCloudSyncLine();
}

function saveProfile() {
  const nameInput = document.getElementById('set-name');
  S.name = sanitizeText(nameInput.value, 48) || 'Player';
  delete nameInput.dataset.dirty;
  S.cls = document.getElementById('set-class').value;
  S.focusArea = document.getElementById('set-focus').value;
  toast('Profile saved', 'lvl');
  save();
  renderAll();
}

function uploadAvatar(e) {
  const file = e.target.files[0];
  if (!file) return;
  if (file.size > 5 * 1024 * 1024) {
    toast('Image too large (max 5MB)', 'ach');
    return;
  }
  const reader = new FileReader();
  reader.onload = (ev) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement('canvas');
      const size = 200;
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      const ratio = Math.max(size / img.width, size / img.height);
      const w = img.width * ratio;
      const h = img.height * ratio;
      ctx.drawImage(img, (size - w) / 2, (size - h) / 2, w, h);
      S.avatar = canvas.toDataURL('image/jpeg', 0.85);
      save();
      renderAll();
      toast('Avatar updated', 'lvl');
    };
    img.src = ev.target.result;
  };
  reader.readAsDataURL(file);
  e.target.value = '';
}

function removeAvatar() {
  S.avatar = null;
  save();
  renderAll();
  toast('Avatar removed', 'xp');
}

function exportData() {
  const data = JSON.stringify(S, null, 2);
  const blob = new Blob([data], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const safeName = S.name.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'player';
  a.download = `kairo-${safeName}-${today()}.json`;
  a.click();
  URL.revokeObjectURL(url);
  toast('Data exported', 'lvl');
}

function importData(e) {
  const file = e.target.files[0];
  if (!file) return;
  if (file.size > 5 * 1024 * 1024) {
    toast('Import failed: file is larger than 5 MB.', 'ach');
    e.target.value = '';
    return;
  }
  const reader = new FileReader();
  reader.onload = (ev) => {
    const previousState = S;
    try {
      const data = JSON.parse(ev.target.result);
      if (!data || typeof data !== 'object' || Array.isArray(data) || !data.name || !data.stats) {
        throw new Error('Invalid file');
      }
      S = data;
      normalizeStateInPlace();
      const normalized = S;
      S = previousState;
      if (!confirm('Import will replace all current data. Continue?')) return;
      S = normalized;
      save();
      initApp();
      toast('Data imported successfully', 'lvl');
    } catch (err) {
      S = previousState;
      toast('Import failed: ' + err.message, 'ach');
    } finally {
      e.target.value = '';
    }
  };
  reader.readAsText(file);
}

async function resetAll() {
  if (!confirm('⚠ This will permanently delete ALL your data. Are you sure?')) return;
  if (!confirm('Last chance — really reset everything?')) return;
  const expectedUserId = currentAuthUser?.id || null;
  // Capture the key now: after the awaits below, activeStorageKey may already
  // point at a different account, and we must never wipe that account's data.
  const authContext = captureAuthContext();
  const capturedStorageKey = authContext.storageKey;
  if (window.electron?.clearData) {
    try {
      const result = await window.electron.clearData(expectedUserId);
      if (authContextChanged(authContext)) {
        toast('A different account signed in. Reset was cancelled.', 'ach');
        return;
      }
      if (!result?.success) {
        toast(result?.error || 'Could not safely reset data', 'ach');
        return;
      }
    } catch (error) {
      toast(error?.message || 'Could not safely reset data', 'ach');
      return;
    }
  }
  if (window.electron?.signOut) {
    try {
      const result = await window.electron.signOut(expectedUserId);
      if (authContextChanged(authContext)) {
        toast('A different account signed in. Reset was cancelled.', 'ach');
        return;
      }
      if (!result?.success) {
        toast(result?.error || 'Data was cleared, but sign-out could not finish', 'ach');
        return;
      }
    } catch (error) {
      toast(error?.message || 'Data was cleared, but sign-out could not finish', 'ach');
      return;
    }
  }
  localStorage.removeItem(capturedStorageKey);
  localStorage.removeItem('kairo_has_account');
  localStorage.removeItem(ACTIVE_ACCOUNT_KEY);
  localStorage.removeItem(ONBOARDING_DRAFT_KEY);
  localStorage.removeItem(PENDING_KEY);
  localStorage.removeItem(LEGACY_KEY);
  location.reload();
}

// ─── BONUS HELPERS ────────────────────────────────────────────────────────────
function _addStatBonus(bonuses, statBonus) {
  if (!statBonus) return;
  Object.entries(statBonus).forEach(([k, v]) => { bonuses[k] = (bonuses[k] || 0) + v; });
}

function getTotalXpBonus() {
  let b = 0;
  Object.values(S.equippedGear || {}).forEach(gid => {
    const g = GEAR.find(x => x.id === gid);
    if (g && g.bonus.xpMult) b += g.bonus.xpMult;
  });
  Object.entries(S.unlockedSkillNodes || {}).forEach(([aid, nodes]) => {
    (nodes || []).forEach(i => { const n = (SKILL_TREES[aid] || [])[i]; if (n && n.bonus.xpMult) b += n.bonus.xpMult; });
  });
  (S.runes || []).filter(r => r.active).forEach(r => {
    const rune = RUNES.find(x => x.id === r.runeId);
    if (rune && rune.bonus.xpMult) b += rune.bonus.xpMult;
  });
  return b;
}

function getTotalGoldBonus() {
  let b = 0;
  Object.values(S.equippedGear || {}).forEach(gid => {
    const g = GEAR.find(x => x.id === gid);
    if (g && g.bonus.goldMult) b += g.bonus.goldMult;
  });
  Object.entries(S.unlockedSkillNodes || {}).forEach(([aid, nodes]) => {
    (nodes || []).forEach(i => { const n = (SKILL_TREES[aid] || [])[i]; if (n && n.bonus.goldMult) b += n.bonus.goldMult; });
  });
  (S.runes || []).filter(r => r.active).forEach(r => {
    const rune = RUNES.find(x => x.id === r.runeId);
    if (rune && rune.bonus.goldMult) b += rune.bonus.goldMult;
  });
  return b;
}

function getStatBonuses() {
  const bonuses = {};
  Object.values(S.equippedGear || {}).forEach(gid => {
    const g = GEAR.find(x => x.id === gid);
    if (g) _addStatBonus(bonuses, g.bonus.statBonus);
  });
  Object.entries(S.unlockedSkillNodes || {}).forEach(([aid, nodes]) => {
    (nodes || []).forEach(i => { const n = (SKILL_TREES[aid] || [])[i]; if (n) _addStatBonus(bonuses, n.bonus.statBonus); });
  });
  (S.runes || []).filter(r => r.active).forEach(r => {
    const rune = RUNES.find(x => x.id === r.runeId);
    if (rune) _addStatBonus(bonuses, rune.bonus.statBonus);
  });
  return bonuses;
}

function getEffectiveStats() {
  const base = { ...S.stats };
  const bonuses = getStatBonuses();
  const result = {};
  ['hp', 'focus', 'energy', 'social', 'finance'].forEach(k => { result[k] = (base[k] || 0) + (bonuses[k] || 0); });
  return result;
}

// ─── GAMEPLAY ────────────────────────────────────────────────────────────────
function awardXp(amount, label, areaId, isQuest) {
  if (!isFocusMode() && areaId && S.focusArea === areaId) amount = Math.floor(amount * 1.25);
  if (!isFocusMode()) amount = applyCoachBuff(amount, areaId, isQuest);
  const mult = getBoostMultiplier();
  if (mult > 1) amount = Math.floor(amount * mult);
  const xpBonus = isFocusMode() ? 0 : getTotalXpBonus();
  if (xpBonus > 0) amount = Math.floor(amount * (1 + xpBonus));
  S.xp += amount;
  S.totalXp += amount;
  while (S.xp >= S.xpNext) {
    S.xp -= S.xpNext;
    S.level++;
    S.xpNext = xpForLevel(S.level);
    if (!isFocusMode()) {
      toast(`▲ LEVEL UP → ${S.level}`, 'lvl');
      showLevelUpAnimation(S.level);
    }
  }
  if (!isFocusMode()) toast(`+${amount} XP  ${label}${mult > 1 ? ' ⚡' : ''}`, 'xp');
  if (S.streak >= 7 && !S.streakBonusClaimed7) {
    S.streakBonusClaimed7 = true;
    setTimeout(() => awardXp(100, '7-day streak bonus'), 200);
  }
  if (S.streak >= 30 && !S.streakBonusClaimed30) {
    S.streakBonusClaimed30 = true;
    setTimeout(() => awardXp(500, '30-day streak bonus'), 400);
  }
  return amount;
}

function getBoostMultiplier() {
  if (isFocusMode()) return 1;
  cleanExpiredBoosts();
  const xpBoosts = S.boosts.filter((b) => b.type === 'xp' && !b.paused);
  if (!xpBoosts.length) return 1;
  return xpBoosts.reduce((m, b) => Math.max(m, b.mult), 1);
}

function cleanExpiredBoosts() {
  const now = Date.now();
  const before = S.boosts.length;
  S.boosts = S.boosts.filter((b) => b.paused || b.expiresAt > now);
  if (S.boosts.length !== before) save();
}

function awardAreaXp(areaId, amount) {
  const a = S.areas.find((x) => x.id === areaId);
  if (!a) return;
  if (!isFocusMode()) amount = applyCoachBuff(amount, areaId, false);
  if (a.totalXp === undefined) a.totalXp = 0;
  a.totalXp += amount;
  a.xp += amount;
  while (a.xp >= a.next) {
    a.xp -= a.next;
    a.lv++;
    a.next = a.next + 200;
  }
  return amount;
}

function addRewardEntry(sourceType, sourceId, details) {
  const entry = {
    id: nanoid(), sourceType, sourceId: safeId(sourceId, 'source'), date: today(),
    xp: Math.max(0, Math.round(details.xp || 0)), gold: Math.max(0, Math.round(details.gold || 0)),
    areaId: details.areaId || '', areaXp: Math.max(0, Math.round(details.areaXp || 0)),
  };
  S.rewardLedger.push(entry);
  return entry;
}

function revokeReward(sourceType, sourceId, date = today()) {
  const index = S.rewardLedger.findIndex(entry => entry.sourceType === sourceType && entry.sourceId === sourceId && entry.date === date);
  if (index < 0) return null;
  const [entry] = S.rewardLedger.splice(index, 1);
  S.totalXp = Math.max(0, S.totalXp - entry.xp);
  S.gold = Math.max(0, S.gold - entry.gold);
  syncLevelFromTotalXp();
  if (entry.areaId && entry.areaXp) {
    const area = S.areas.find(item => item.id === entry.areaId);
    if (area) {
      area.totalXp = Math.max(0, (area.totalXp || 0) - entry.areaXp);
      syncAreaFromTotalXp(area);
    }
  }
  return entry;
}

function toggleHabit(hid) {
  const h = S.habits.find((x) => x.id === hid);
  if (!h) return;
  const t = today();
  if (h.dates.includes(t)) {
    h.dates = h.dates.filter((d) => d !== t);
    const reward = revokeReward('habit', hid, t);
    const rec = S.dayRecords.find((r) => r.date === t);
    if (rec) {
      rec.habitsCompleted = rec.habitsCompleted.filter(id => id !== hid);
      if (reward) rec.xpEarned = Math.max(0, rec.xpEarned - reward.xp);
    }
    removeActivityEvent('habit', hid, t);
    if (isFocusMode()) toast('Habit marked incomplete.', 'xp');
  } else {
    h.dates.push(t);
    const hr = new Date().getHours();
    if (hr >= 0 && hr < 4) S.lateLogCount = (S.lateLogCount || 0) + 1;
    if (hr < 7 && h.name.toLowerCase().includes('morning')) S.earlyMorningCount = (S.earlyMorningCount || 0) + 1;
    const awardedXp = awardXp(h.xp, h.name, h.area);
    const areaXp = awardAreaXp(h.area, Math.floor(h.xp * 0.5));
    const gold = Math.floor(h.xp * 0.2 * (1 + (isFocusMode() ? 0 : getTotalGoldBonus())));
    S.gold += gold;
    addRewardEntry('habit', hid, { xp: awardedXp, gold, areaId: h.area, areaXp });
    S.debuffs = S.debuffs.filter((d) => d.source !== hid);
    const rec = S.dayRecords.find((r) => r.date === t);
    if (rec && !rec.habitsCompleted.includes(hid)) {
      rec.habitsCompleted.push(hid);
      rec.xpEarned += awardedXp;
    }
    recordActivityEvent('habit', hid, { area: h.area });
    if (isFocusMode()) toast('Habit complete. Nice work.', 'lvl');
    checkAchievements();
    checkCoachUnlocks();
  }
  save();
  renderAll();
  if (h.dates.includes(today())) {
    setTimeout(() => phantomDecodeElement(
      document.querySelector('[data-hid="' + hid + '"]')?.nextElementSibling
    ), 0);
  }
}

function completeQuest(qid) {
  const q = S.quests.find((x) => x.id === qid);
  if (!q || q.status === 'completed') return;
  if (q.subtasks && q.subtasks.some(step => !step.done)) {
    toast('Finish every step before completing this goal.', 'ach');
    return;
  }
  q.status = 'completed';
  q.completedAt = today();
  S.questsDone++;
  if (q.type === 'boss') S.bossDone++;
  const gold = Math.floor(q.gold * (1 + (isFocusMode() ? 0 : getTotalGoldBonus())));
  S.gold += gold;
  const awardedXp = awardXp(q.xp, q.title, q.area, true);
  if (!isFocusMode() && q.type === 'boss' && Math.random() < 0.4) {
    const dropped = RUNES[Math.floor(Math.random() * RUNES.length)];
    const savedRune = { id: nanoid(), runeId: dropped.id, active: false };
    S.runes.push(savedRune);
    q.rewardRuneId = savedRune.id;
    setTimeout(() => toast(`${dropped.icon} Rune Drop: ${dropped.name}!`, 'ach'), 400);
  }
  const areaXp = awardAreaXp(q.area, Math.floor(q.xp * 0.3));
  addRewardEntry('quest', qid, { xp: awardedXp, gold, areaId: q.area, areaXp });
  const rec = S.dayRecords.find((r) => r.date === today());
  if (rec) {
    if (!rec.questsCompleted.includes(qid)) rec.questsCompleted.push(qid);
    rec.xpEarned += awardedXp;
  }
  recordActivityEvent('quest', qid, { area: q.area, questType: q.type });
  if (isFocusMode()) toast('Goal complete. Progress saved.', 'lvl');
  checkAchievements();
  checkCoachUnlocks();
  save();
  renderAll();
  setTimeout(() => phantomDecodeElement(
    document.querySelector('.quest-card [data-qid="' + qid + '"]') ||
    document.querySelector('[data-qid="' + qid + '"]')
  ), 0);
}

function undoQuestCompletion(qid) {
  const q = S.quests.find((x) => x.id === qid);
  if (!q || q.status !== 'completed') return;
  const completedDate = q.completedAt || today();
  const reversedReward = revokeReward('quest', qid, completedDate);
  if (q.rewardRuneId) {
    S.runes = S.runes.filter(rune => rune.id !== q.rewardRuneId);
    delete q.rewardRuneId;
  }
  q.status = 'active';
  delete q.completedAt;
  S.questsDone = Math.max(0, S.questsDone - 1);
  if (q.type === 'boss') S.bossDone = Math.max(0, S.bossDone - 1);
  const rec = S.dayRecords.find(record => record.date === completedDate);
  if (rec) {
    rec.questsCompleted = rec.questsCompleted.filter(id => id !== qid);
    if (reversedReward) rec.xpEarned = Math.max(0, rec.xpEarned - reversedReward.xp);
  }
  removeActivityEvent('quest', qid, completedDate);
  save();
  renderAll();
  toast(reversedReward ? 'Goal reopened and rewards reversed.' : 'Goal reopened. Legacy rewards were left unchanged.', 'xp');
}

function deleteQuest(qid) {
  if (!confirm('Delete this goal? This cannot be undone.')) return;
  S.quests = S.quests.filter((q) => q.id !== qid);
  save();
  renderAll();
  toast('Goal deleted', 'xp');
}

function deleteHabit(hid) {
  if (!confirm('Delete this habit? All progress will be lost.')) return;
  S.habits = S.habits.filter((h) => h.id !== hid);
  S.generatedHabitIds = S.generatedHabitIds.filter((id) => id !== hid);
  S.debuffs = S.debuffs.filter((d) => d.source !== hid);
  save();
  renderAll();
  toast('Habit deleted', 'xp');
}

function toggleSubtask(qid, sid) {
  const q = S.quests.find((x) => x.id === qid);
  if (!q) return;
  const s = q.subtasks.find((x) => x.id === sid);
  if (s) s.done = !s.done;
  save();
  renderQuestsBoard();
}

function clearDebuff(did) {
  S.debuffs = S.debuffs.filter((d) => d.id !== did);
  save();
  renderDebuffs();
  renderTopBar();
}

function saveFocus() {
  const input = document.getElementById('focus-note');
  if (!input) return;
  const val = sanitizeText(input.value, 1000);
  S.focusNote = val;
  const rec = S.dayRecords.find((r) => r.date === today());
  if (rec) rec.focusNote = val;
  save();
  if (S.dailyChallenge && S.dailyChallenge.id === 'focus_note') renderDailyChallenge();
}

const QUEST_REWARDS = {
  side: { xp: 40, gold: 10 }, main: { xp: 90, gold: 25 },
  epic: { xp: 180, gold: 60 }, boss: { xp: 300, gold: 120 },
};
const HABIT_REWARDS = { C: 15, B: 25, A: 40, S: 60 };

function updateRewardPreviews() {
  const questType = document.getElementById('q-type');
  const habitRarity = document.getElementById('h-rarity');
  const questPreview = document.getElementById('q-reward-preview');
  const habitPreview = document.getElementById('h-reward-preview');
  if (questType && questPreview) {
    const reward = QUEST_REWARDS[questType.value] || QUEST_REWARDS.side;
    questPreview.textContent = `Fair reward: +${reward.xp} XP · +${reward.gold} gold`;
  }
  if (habitRarity && habitPreview) {
    habitPreview.textContent = `Fair reward: +${HABIT_REWARDS[habitRarity.value] || 15} XP. Missing a day has no automatic penalty.`;
  }
}

function addQuest() {
  const title = sanitizeText(document.getElementById('q-title').value, 120);
  if (!title) return;
  const type = document.getElementById('q-type').value;
  const reward = QUEST_REWARDS[type] || QUEST_REWARDS.side;
  const stepLines = document.getElementById('q-steps').value.split(/\r?\n/).map(line => sanitizeText(line, 120)).filter(Boolean).slice(0, 20);
  S.quests.push({
    id: nanoid(),
    title,
    desc: sanitizeText(document.getElementById('q-desc').value, 500),
    type,
    area: document.getElementById('q-area').value,
    xp: reward.xp,
    gold: reward.gold,
    status: 'active',
    subtasks: stepLines.map(step => ({ id: nanoid(), title: step, done: false })),
    createdAt: today(),
  });
  closeModal('quest-modal');
  document.getElementById('q-title').value = '';
  document.getElementById('q-desc').value = '';
  document.getElementById('q-steps').value = '';
  questFilter = 'all';
  document.querySelectorAll('#quest-filters .filt').forEach((b) => b.classList.remove('active'));
  const allBtn = document.querySelector('#quest-filters .filt');
  if (allBtn) allBtn.classList.add('active');
  save();
  renderAll();
  toast(`Goal added: ${title}`, 'lvl');
}

function addHabit() {
  const name = sanitizeText(document.getElementById('h-name').value, 100);
  if (!name) return;
  const area = document.getElementById('h-area').value;
  const rarity = document.getElementById('h-rarity').value;
  const statMap = { body: 'hp', mind: 'focus', career: 'focus', finance: 'finance', social: 'social', creative: 'energy' };
  S.habits.push({
    id: nanoid(),
    name,
    cue: sanitizeText(document.getElementById('h-cue').value, 120),
    area,
    rarity,
    xp: HABIT_REWARDS[rarity] || 15,
    penalty: 0,
    pStat: statMap[area] || 'hp',
    dates: [],
    active: true,
    createdAt: today(),
  });
  closeModal('habit-modal');
  document.getElementById('h-name').value = '';
  document.getElementById('h-cue').value = '';
  save();
  renderAll();
  toast(`Habit added: ${name}`, 'lvl');
}

// ─── COACH SYSTEM ────────────────────────────────────────────────────────────
function applyCoachBuff(baseXp, areaId, isQuest) {
  const coach = COACHES.find((c) => c.id === S.activeCoach);
  if (!coach) return baseXp;
  const { type, amount } = coach.buff;
  const mult = 1 + amount / 100;
  if (type === 'xp_all') return Math.floor(baseXp * mult);
  if (type === 'xp_quests' && isQuest) return Math.floor(baseXp * mult);
  if (type === 'xp_mind' && areaId === 'mind') return Math.floor(baseXp * mult);
  if (type === 'xp_body' && areaId === 'body') return Math.floor(baseXp * mult);
  return baseXp;
}

function checkCoachUnlocks() {
  COACHES.forEach((coach) => {
    if (S.unlockedCoaches.includes(coach.id)) return;
    if (coach.cost > 0) return;
    let eligible = false;
    if (coach.unlockCondition === 'streak_30') {
      eligible = S.streak >= 30;
    } else if (coach.unlockCondition === 'boss_10') {
      eligible = S.bossDone >= 10;
    } else if (!coach.unlockCondition) {
      eligible = S.level >= coach.unlockLevel;
    }
    if (eligible) {
      S.unlockedCoaches.push(coach.id);
      if (!isFocusMode()) toast(`★ Coach Unlocked: ${coach.emoji} ${coach.name}!`, 'ach');
    }
  });
}

function getCoachQuote() {
  const coach = COACHES.find((c) => c.id === S.activeCoach);
  if (!coach) return '';
  const h = new Date().getHours();
  let period;
  if (h >= 6 && h < 12) period = 'morning';
  else if (h >= 12 && h < 18) period = 'noon';
  else period = 'evening';
  const quotes = coach.quotes[period];
  const dateNum = parseInt(today().replace(/-/g, ''), 10);
  return quotes[dateNum % quotes.length];
}

function showStreakCoachQuote(streak) {
  const coach = COACHES.find((c) => c.id === S.activeCoach);
  if (!coach) return;
  const milestones = [3, 7, 30, 100];
  for (const m of milestones) {
    if (streak === m && coach.quotes.streak[m]) {
      setTimeout(() => toast(`${coach.emoji} "${coach.quotes.streak[m]}"`, 'ach'), 400);
      break;
    }
  }
}

function selectCoach(id) {
  if (!S.unlockedCoaches.includes(id)) {
    toast('Coach not unlocked yet', 'ach');
    return;
  }
  S.activeCoach = id;
  const coach = COACHES.find((c) => c.id === id);
  toast(`${coach.emoji} ${coach.name} is now your coach`, 'lvl');
  save();
  renderAll();
}

function buyCoach(id) {
  const coach = COACHES.find((c) => c.id === id);
  if (!coach || S.unlockedCoaches.includes(id)) return;
  if (S.level < coach.unlockLevel) {
    toast(`Requires Level ${coach.unlockLevel}`, 'ach');
    return;
  }
  if (S.gold < coach.cost) {
    toast('Not enough gold', 'ach');
    return;
  }
  S.gold -= coach.cost;
  S.unlockedCoaches.push(id);
  toast(`${coach.emoji} ${coach.name} unlocked!`, 'ach');
  save();
  renderCoach();
  renderTopBar();
  renderShop();
}

function renderCoach() {
  const activeCoach = COACHES.find((c) => c.id === S.activeCoach) || COACHES[0];
  const quote = getCoachQuote();
  const bondDays = S.coachBondDays[activeCoach.id] || 0;

  const widget = document.getElementById('coach-home-widget');
  if (widget) {
    widget.innerHTML = `
      <div class="card-label">ACTIVE COACH <span style="color:var(--dim)">${activeCoach.emoji} ${activeCoach.name.toUpperCase()}</span></div>
      <div class="coach-quote-box">${quote}</div>
      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:10px">
        <span style="font-size:10px;color:var(--green)">${activeCoach.buffDesc}</span>
        <span class="coach-bond-tag">${bondDays}d bonded</span>
      </div>`;
  }

  const activePanel = document.getElementById('coach-active-panel');
  if (activePanel) {
    activePanel.innerHTML = `
      <div class="card-label">ACTIVE COACH</div>
      <div style="display:flex;align-items:center;gap:16px;margin-bottom:14px">
        <div style="font-size:44px;line-height:1">${activeCoach.emoji}</div>
        <div>
          <div style="font-size:16px;font-weight:600">${activeCoach.name}</div>
          <div style="font-size:11px;color:var(--muted);margin-top:3px">${activeCoach.style}</div>
          <div style="display:flex;gap:12px;margin-top:6px;flex-wrap:wrap">
            <span style="font-size:10px;color:var(--green)">${activeCoach.buffDesc}</span>
            <span class="coach-bond-tag">${bondDays} days bonded</span>
          </div>
        </div>
      </div>
      <div class="coach-quote-box">${quote}</div>`;
  }

  const grid = document.getElementById('coaches-grid');
  if (!grid) return;
  grid.innerHTML = COACHES.map((coach) => {
    const owned = S.unlockedCoaches.includes(coach.id);
    const active = S.activeCoach === coach.id;
    const bond = S.coachBondDays[coach.id] || 0;
    let lockInfo = '';
    let action = '';

    if (active) {
      action = `<div style="font-size:10px;color:var(--green);margin-top:8px;letter-spacing:.06em">✓ ACTIVE</div>`;
    } else if (owned) {
      action = `<button class="btn btn-primary" style="font-size:9px;width:100%;margin-top:8px" onclick="selectCoach('${coach.id}')">SELECT</button>`;
    } else if (coach.cost > 0) {
      const canBuy = S.level >= coach.unlockLevel && S.gold >= coach.cost;
      const visible = S.level >= coach.unlockLevel;
      if (visible) {
        action = `<button class="btn btn-primary" style="font-size:9px;width:100%;margin-top:8px${canBuy ? '' : ';opacity:.4;cursor:not-allowed'}" onclick="buyCoach('${coach.id}')">BUY — ${coach.cost} GOLD</button>`;
      } else {
        lockInfo = `Level ${coach.unlockLevel} required`;
      }
    } else if (coach.unlockCondition === 'streak_30') {
      lockInfo = `30-day streak (${Math.min(S.streak, 30)}/30)`;
    } else if (coach.unlockCondition === 'boss_10') {
      lockInfo = `10 milestone goals (${Math.min(S.bossDone, 10)}/10)`;
    } else if (coach.unlockLevel > 1) {
      lockInfo = `Level ${coach.unlockLevel} (current: ${S.level})`;
    }

    const isLocked = !owned && !action;
    return `<div class="coach-item${active ? ' active-coach' : ''}${owned ? ' selectable' : ''}${isLocked ? ' coach-locked' : ''}">
      <div class="coach-emoji">${coach.emoji}</div>
      <div class="coach-name">${coach.name}</div>
      <div class="coach-style">${coach.style}</div>
      <div class="coach-buff-tag">${coach.buffDesc}</div>
      ${bond > 0 ? `<div class="coach-bond-tag">${bond}d bonded</div>` : ''}
      ${lockInfo ? `<div class="coach-lock-info">🔒 ${lockInfo}</div>` : ''}
      ${action}
    </div>`;
  }).join('');
}

// ─── ACHIEVEMENTS ────────────────────────────────────────────────────────────
function checkAchievements() {
  const prev = S.achievements.filter((a) => a.unlocked).length;
  S.achievements.forEach((a) => {
    if (a.unlocked) return;
    let unlock = false;
    const hCount = (name) =>
      S.habits
        .filter((h) => h.name.toLowerCase().includes(name))
        .reduce((s, h) => s + h.dates.length, 0);
    switch (a.id) {
      case 'streak_7':
        unlock = S.streak >= 7;
        break;
      case 'streak_30':
        unlock = S.streak >= 30;
        break;
      case 'streak_100':
        unlock = S.streak >= 100;
        break;
      case 'first_quest':
        unlock = S.questsDone >= 1;
        break;
      case 'boss_slayer':
        unlock = S.bossDone >= 3;
        break;
      case 'level_20':
        unlock = S.level >= 20;
        break;
      case 'sovereign':
        unlock = S.areas.every((x) => x.lv >= 10);
        break;
      case 'polymath':
        unlock = S.areas.filter((x) => x.lv >= 10).length >= 3;
        break;
      case 'deep_10':
        unlock = hCount('deep work') >= 10;
        break;
      case 'deep_100':
        unlock = hCount('deep work') >= 100;
        break;
      case 'first_video':
        unlock = S.quests.some(
          (q) => q.type === 'main' && q.area === 'creative' && q.status === 'completed'
        );
        break;
      case 'the_grind':
        unlock = S.habits.reduce((s, h) => s + h.dates.length, 0) >= 50;
        break;
      case 'clean_7': {
        const h = S.habits.find(x => x.name.toLowerCase().includes('junk'));
        unlock = h ? hasConsecutiveDays(h.dates, 7) : false;
        break;
      }
      case 'scribe_7': {
        const h = S.habits.find(x => x.name.toLowerCase().includes('journal'));
        unlock = h ? hasConsecutiveDays(h.dates, 7) : false;
        break;
      }
      case 'cold_14':
        unlock = hCount('cold') >= 14;
        break;
      case 'am_30':
        unlock = hCount('morning') >= 30;
        break;
      case 'gym_20': {
        const mo = today().slice(0, 7);
        const days = new Set(
          S.habits
            .filter(x => x.name.toLowerCase().includes('exercise') || x.name.toLowerCase().includes('gym'))
            .flatMap(x => x.dates)
            .filter(d => d.startsWith(mo))
        );
        unlock = days.size >= 20;
        break;
      }
      case 'subs_1k':
        unlock = S.quests.some(q =>
          (q.title.toLowerCase().includes('1,000') || q.title.toLowerCase().includes('1k')) &&
          q.title.toLowerCase().includes('sub') && q.status === 'completed');
        break;
      case 'subs_10k':
        unlock = S.quests.some(q =>
          (q.title.toLowerCase().includes('10,000') || q.title.toLowerCase().includes('10k')) &&
          q.title.toLowerCase().includes('sub') && q.status === 'completed');
        break;
      case 'mrr_1k':
        unlock = S.quests.some(q =>
          q.type === 'boss' && q.area === 'finance' &&
          (q.title.toLowerCase().includes('mrr') || (q.title.toLowerCase().includes('1,000') && q.title.toLowerCase().includes('mrr'))) &&
          q.status === 'completed');
        break;
      case 'no_signal':
        unlock = S.quests.some(q =>
          q.type === 'epic' &&
          (q.title.toLowerCase().includes('social media') || q.title.toLowerCase().includes('no social')) &&
          q.status === 'completed');
        break;
      case 'ghost_proto':
        unlock = S.quests.some(q =>
          q.title.toLowerCase().includes('60') &&
          q.title.toLowerCase().includes('social') &&
          q.status === 'completed');
        break;
      case 'reader_5':
        unlock = S.quests.filter(q =>
          (q.title.toLowerCase().includes('read') || q.title.toLowerCase().includes('book')) &&
          q.status === 'completed').length >= 5;
        break;
      case 'monk_mode':
        unlock = S.habits.length > 0 && hasAllHabitsConsecutive(S.habits, 7);
        break;
      case 'resilient':
        unlock = S.hadStreakReset && S.streak >= 3;
        break;
      case 'night_owl':
        unlock = (S.lateLogCount || 0) >= 5;
        break;
      case 'budget_30':
        unlock = S.habits
          .filter(x => x.area === 'finance')
          .reduce((s, x) => s + x.dates.length, 0) >= 30;
        break;
      case 'silent_mind':
        unlock = hCount('meditat') >= 30;
        break;
      case 'early_bird':
        unlock = (S.earlyMorningCount || 0) >= 10;
        break;
      case 'debt_zero':
        unlock = S.quests.some(q =>
          q.area === 'finance' && q.title.toLowerCase().includes('debt') && q.status === 'completed');
        break;
      case 'social_regen':
        unlock = S.quests.some(q => q.area === 'social' && q.status === 'completed');
        break;
      case 'hydrated': {
        const wh = S.habits.filter(x => x.name.toLowerCase().includes('water'));
        unlock = wh.some(x => hasConsecutiveDays(x.dates, 7));
        break;
      }
    }
    if (unlock) {
      a.unlocked = true;
      a.unlockedAt = today();
      if (!isFocusMode()) toast(`★ ACHIEVEMENT: ${a.name} [${a.rarity}]`, 'ach');
      setTimeout(() => awardXp(a.xpR, 'achievement'), 200);
    }
  });
  const after = S.achievements.filter((a) => a.unlocked).length;
  if (after > prev) save();
}

// ─── FILTERS & TABS ───────────────────────────────────────────────────────────
function filterQuests(f, btn) {
  questFilter = f;
  document.querySelectorAll('#quest-filters .filt').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  renderQuestsBoard();
}

function filterAchs(f, btn) {
  achFilter = f;
  document.querySelectorAll('.filters .filt').forEach((b) => b.classList.remove('active'));
  btn.classList.add('active');
  renderAchievements();
}

function setTab(tab, btn) {
  document.querySelectorAll('.page').forEach((p) => p.classList.remove('active'));
  document.querySelectorAll('.nav-btn').forEach((b) => {
    b.classList.remove('active');
    b.removeAttribute('aria-current');
  });
  document.getElementById('page-' + tab).classList.add('active');
  if (btn) {
    btn.classList.add('active');
    btn.setAttribute('aria-current', 'page');
  }
}

// ─── MODAL ────────────────────────────────────────────────────────────────────
let lastModalTrigger = null;
function openModal(id) {
  const modal = document.getElementById(id);
  if (!modal) return;
  lastModalTrigger = document.activeElement;
  modal.classList.add('open');
  updateRewardPreviews();
  const firstField = modal.querySelector('input:not([type="file"]), textarea, select, button');
  if (firstField) setTimeout(() => firstField.focus(), 0);
}

function closeModal(id) {
  if (id === 'delete-account-modal' && accountDeletionInProgress) return;
  const modal = document.getElementById(id);
  if (modal) modal.classList.remove('open');
  if (lastModalTrigger && typeof lastModalTrigger.focus === 'function') lastModalTrigger.focus();
  lastModalTrigger = null;
}

document.querySelectorAll('.modal-bg').forEach((m) => {
  m.addEventListener('click', (e) => {
    if (e.target !== m) return;
    if (m.id === 'migration-choice-modal') {
      resolveMigrationChoice('cancel');
      return;
    }
    if (m.id === 'delete-account-modal') {
      closeDeleteAccountModal();
      return;
    }
    m.classList.remove('open');
  });
});

document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  const migrationModal = document.getElementById('migration-choice-modal');
  if (migrationModal?.classList.contains('open')) {
    resolveMigrationChoice('cancel');
    return;
  }
  const deleteModal = document.getElementById('delete-account-modal');
  if (deleteModal?.classList.contains('open')) {
    closeDeleteAccountModal();
    return;
  }
  const open = document.querySelector('.modal-bg.open');
  if (!open) return;
  closeModal(open.id);
});

// ─── TOAST ───────────────────────────────────────────────────────────────────
function toast(msg, type = 'xp') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  document.getElementById('toasts').appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

// ─── LEVEL-UP ANIMATION ───────────────────────────────────────────────────────
function showLevelUpAnimation(level) {
  if (isMinimal()) return;
  const overlay = document.getElementById('lvlup-overlay');
  const text = document.getElementById('lvlup-text');
  if (!overlay || !text) return;
  text.textContent = 'LEVEL ' + level;
  overlay.classList.add('show');
  setTimeout(() => overlay.classList.remove('show'), 1700);
}

// ─── GEAR ACTIONS ─────────────────────────────────────────────────────────────
function equipGear(gearId) {
  const g = GEAR.find(x => x.id === gearId);
  if (!g) return;
  const area = S.areas.find(a => a.id === g.area);
  if (!area || area.lv < g.areaLv) {
    toast(`Requires ${g.area} Lv ${g.areaLv}`, 'ach');
    return;
  }
  S.equippedGear[g.slot] = gearId;
  toast(`Equipped: ${g.icon} ${g.name}`, 'lvl');
  save();
  renderAll();
}

function unequipGear(slot) {
  delete S.equippedGear[slot];
  toast('Gear unequipped', 'xp');
  save();
  renderAll();
}

// ─── SKILL NODE ACTIONS ───────────────────────────────────────────────────────
function unlockSkillNode(areaId, nodeIdx) {
  const tree = SKILL_TREES[areaId];
  if (!tree || nodeIdx >= tree.length) return;
  const node = tree[nodeIdx];
  if (!S.unlockedSkillNodes[areaId]) S.unlockedSkillNodes[areaId] = [];
  const nodes = S.unlockedSkillNodes[areaId];
  if (nodes.includes(nodeIdx)) return;
  if (nodeIdx > 0 && !nodes.includes(nodeIdx - 1)) {
    toast('Unlock previous node first', 'ach');
    return;
  }
  const area = S.areas.find(a => a.id === areaId);
  if (!area) return;
  const bank = area.totalXp || 0;
  if (bank < node.cost) {
    toast(`Need ${node.cost} area XP (have ${bank})`, 'ach');
    return;
  }
  area.totalXp -= node.cost;
  nodes.push(nodeIdx);
  toast(`✦ ${node.name} unlocked! (${node.bonusDesc})`, 'lvl');
  save();
  renderAll();
}

// ─── RUNE ACTIONS ─────────────────────────────────────────────────────────────
function buyRune(runeId) {
  const rune = RUNES.find(x => x.id === runeId);
  if (!rune) return;
  if (S.gold < rune.price) { toast('Not enough gold', 'ach'); return; }
  S.gold -= rune.price;
  if (!S.runes) S.runes = [];
  S.runes.push({ id: nanoid(), runeId, active: false });
  toast(`${rune.icon} ${rune.name} acquired!`, 'ach');
  save();
  renderAll();
}

function activateRune(savedId) {
  const activeCount = (S.runes || []).filter(r => r.active).length;
  if (activeCount >= 5) { toast('Max 5 runes active', 'ach'); return; }
  const r = (S.runes || []).find(x => x.id === savedId);
  if (!r) return;
  r.active = true;
  const rune = RUNES.find(x => x.id === r.runeId);
  toast(`${rune ? rune.icon : '✨'} ${rune ? rune.name : 'Rune'} activated!`, 'lvl');
  save();
  renderAll();
}

function deactivateRune(savedId) {
  const r = (S.runes || []).find(x => x.id === savedId);
  if (!r) return;
  r.active = false;
  const rune = RUNES.find(x => x.id === r.runeId);
  toast(`${rune ? rune.name : 'Rune'} deactivated`, 'xp');
  save();
  renderAll();
}

// ─── PERSISTENCE ON QUIT / RETURN ────────────────────────────────────────────
window.addEventListener('beforeunload', () => { if (S) save(); });
window.addEventListener('pagehide', () => { if (S) save(); });

document.addEventListener('visibilitychange', () => {
  if (!S || !S.setupDone) return;
  if (document.visibilityState === 'hidden') {
    save();
  } else {
    dayReset();
    cleanExpiredBoosts();
    renderAll();
  }
});

// ─── EMBER BACKGROUND ─────────────────────────────────────────────────────────
const bgCanvas = document.getElementById('bg-canvas');
const bgCtx = bgCanvas.getContext('2d');
let bgAnimFrame = null;

function resizeBgCanvas() {
  bgCanvas.width = window.innerWidth;
  bgCanvas.height = window.innerHeight;
  initBgAnimation();
}
window.addEventListener('resize', () => {
  clearTimeout(window._resizeTimer);
  window._resizeTimer = setTimeout(resizeBgCanvas, 150);
});

function stopBgAnimation() {
  if (bgAnimFrame) { cancelAnimationFrame(bgAnimFrame); bgAnimFrame = null; }
  bgCtx.clearRect(0, 0, bgCanvas.width, bgCanvas.height);
}

function startEmbers() {
  stopBgAnimation();
  const W = bgCanvas.width = window.innerWidth;
  const H = bgCanvas.height = window.innerHeight;
  const embers = Array.from({length: 70}, () => ({
    x: Math.random() * W,
    y: H + Math.random() * 100,
    r: 1 + Math.random() * 3,
    vy: -(0.5 + Math.random() * 1.5),
    vx: (Math.random() - 0.5) * 0.8,
    life: Math.random(),
    decay: 0.003 + Math.random() * 0.005,
    sway: Math.random() * Math.PI * 2,
    swaySpeed: 0.02 + Math.random() * 0.03,
  }));
  function draw() {
    bgCtx.clearRect(0, 0, W, H);
    embers.forEach(e => {
      e.sway += e.swaySpeed;
      e.x += e.vx + Math.sin(e.sway) * 0.5;
      e.y += e.vy;
      e.life -= e.decay;
      if (e.life <= 0 || e.y < -10) {
        e.x = Math.random() * W;
        e.y = H + 10;
        e.life = 0.8 + Math.random() * 0.2;
        e.r = 1 + Math.random() * 3;
        e.vy = -(0.5 + Math.random() * 1.5);
      }
      const grad = bgCtx.createRadialGradient(e.x, e.y, 0, e.x, e.y, e.r * 3);
      grad.addColorStop(0, `rgba(255,200,80,${e.life * 0.9})`);
      grad.addColorStop(0.4, `rgba(255,80,20,${e.life * 0.5})`);
      grad.addColorStop(1, 'transparent');
      bgCtx.beginPath();
      bgCtx.arc(e.x, e.y, e.r * 3, 0, Math.PI * 2);
      bgCtx.fillStyle = grad;
      bgCtx.fill();
      bgCtx.beginPath();
      bgCtx.arc(e.x, e.y, e.r * 0.6, 0, Math.PI * 2);
      bgCtx.fillStyle = `rgba(255,240,180,${e.life})`;
      bgCtx.fill();
    });
    bgAnimFrame = requestAnimationFrame(draw);
  }
  draw();
}

function startGoldDust() {
  stopBgAnimation();
  const W = bgCanvas.width = window.innerWidth;
  const H = bgCanvas.height = window.innerHeight;
  const dust = Array.from({length: 90}, () => ({
    x: Math.random() * W,
    y: Math.random() * H,
    r: 0.5 + Math.random() * 2.5,
    vx: (Math.random() - 0.5) * 0.3,
    vy: -(0.1 + Math.random() * 0.4),
    alpha: 0.1 + Math.random() * 0.6,
    twinkle: Math.random() * Math.PI * 2,
    twinkleSpeed: 0.02 + Math.random() * 0.04,
  }));
  const flakes = Array.from({length: 12}, () => ({
    x: Math.random() * W,
    y: Math.random() * H,
    size: 4 + Math.random() * 8,
    alpha: 0,
    phase: Math.random() * Math.PI * 2,
    speed: 0.01 + Math.random() * 0.02,
    vy: -(0.05 + Math.random() * 0.15),
  }));
  function draw() {
    bgCtx.clearRect(0, 0, W, H);
    dust.forEach(d => {
      d.x += d.vx; d.y += d.vy;
      d.twinkle += d.twinkleSpeed;
      if (d.y < -5) { d.y = H + 5; d.x = Math.random() * W; }
      const a = d.alpha * (0.5 + Math.sin(d.twinkle) * 0.5);
      const grad = bgCtx.createRadialGradient(d.x, d.y, 0, d.x, d.y, d.r * 2);
      grad.addColorStop(0, `rgba(255,215,0,${a})`);
      grad.addColorStop(0.5, `rgba(255,180,0,${a * 0.5})`);
      grad.addColorStop(1, 'transparent');
      bgCtx.beginPath();
      bgCtx.arc(d.x, d.y, d.r * 2, 0, Math.PI * 2);
      bgCtx.fillStyle = grad;
      bgCtx.fill();
    });
    flakes.forEach(f => {
      f.phase += f.speed;
      f.y += f.vy;
      if (f.y < -20) { f.y = H + 20; f.x = Math.random() * W; }
      f.alpha = Math.max(0, Math.sin(f.phase) * 0.5);
      bgCtx.save();
      bgCtx.translate(f.x, f.y);
      bgCtx.rotate(f.phase);
      bgCtx.globalAlpha = f.alpha;
      bgCtx.beginPath();
      bgCtx.moveTo(0, -f.size);
      bgCtx.lineTo(f.size * 0.3, 0);
      bgCtx.lineTo(0, f.size);
      bgCtx.lineTo(-f.size * 0.3, 0);
      bgCtx.closePath();
      bgCtx.fillStyle = 'rgba(255,230,80,1)';
      bgCtx.fill();
      bgCtx.restore();
    });
    bgAnimFrame = requestAnimationFrame(draw);
  }
  draw();
}

function startSakura() {
  stopBgAnimation();
  const W = bgCanvas.width = window.innerWidth;
  const H = bgCanvas.height = window.innerHeight;
  const petals = Array.from({length: 55}, () => ({
    x: Math.random() * W,
    y: Math.random() * H,
    r: 4 + Math.random() * 6,
    vx: (Math.random() - 0.5) * 0.6,
    vy: 0.4 + Math.random() * 0.8,
    angle: Math.random() * Math.PI * 2,
    spin: (Math.random() - 0.5) * 0.03,
    alpha: 0.2 + Math.random() * 0.5,
    sway: Math.random() * Math.PI * 2,
  }));
  function drawPetal(x, y, r, angle, alpha) {
    bgCtx.save();
    bgCtx.translate(x, y);
    bgCtx.rotate(angle);
    bgCtx.globalAlpha = alpha;
    bgCtx.beginPath();
    bgCtx.ellipse(0, 0, r, r * 0.55, 0, 0, Math.PI * 2);
    bgCtx.fillStyle = 'rgba(255,150,180,1)';
    bgCtx.fill();
    bgCtx.beginPath();
    bgCtx.ellipse(r * 0.3, 0, r * 0.7, r * 0.4, 0.4, 0, Math.PI * 2);
    bgCtx.fillStyle = 'rgba(255,180,200,1)';
    bgCtx.fill();
    bgCtx.restore();
  }
  function draw() {
    bgCtx.clearRect(0, 0, W, H);
    petals.forEach(p => {
      p.sway += 0.015;
      p.x += p.vx + Math.sin(p.sway) * 0.4;
      p.y += p.vy;
      p.angle += p.spin;
      if (p.y > H + 20) { p.y = -20; p.x = Math.random() * W; }
      if (p.x > W + 20) p.x = -20;
      if (p.x < -20) p.x = W + 20;
      drawPetal(p.x, p.y, p.r, p.angle, p.alpha);
    });
    bgAnimFrame = requestAnimationFrame(draw);
  }
  draw();
}

function startMatrixRain() {
  stopBgAnimation();
  const W = bgCanvas.width = window.innerWidth;
  const H = bgCanvas.height = window.innerHeight;
  const cols = Math.floor(W / 18);
  const drops = Array.from({length: cols}, () => Math.random() * -50);
  const chars = 'アイウエオカキクケコサシスセソタチツテトナニヌネノ0123456789ABCDEF';
  function draw() {
    bgCtx.fillStyle = 'rgba(0,0,0,0.08)';
    bgCtx.fillRect(0, 0, W, H);
    bgCtx.font = '13px JetBrains Mono, monospace';
    drops.forEach((y, i) => {
      const char = chars[Math.floor(Math.random() * chars.length)];
      const x = i * 18;
      bgCtx.fillStyle = 'rgba(0,255,100,0.45)';
      bgCtx.fillText(char, x, y * 18);
      bgCtx.fillStyle = 'rgba(0,200,60,0.12)';
      bgCtx.fillText(chars[Math.floor(Math.random() * chars.length)], x, (y - 1) * 18);
      if (y * 18 > H && Math.random() > 0.975) drops[i] = 0;
      drops[i] += 0.5;
    });
    bgAnimFrame = requestAnimationFrame(draw);
  }
  draw();
}

function startNebula() {
  stopBgAnimation();
  const W = bgCanvas.width = window.innerWidth;
  const H = bgCanvas.height = window.innerHeight;
  const stars = Array.from({length: 160}, () => ({
    x: Math.random() * W,
    y: Math.random() * H,
    r: Math.random() * 1.8,
    alpha: 0.2 + Math.random() * 0.7,
    twinkle: Math.random() * Math.PI * 2,
    speed: 0.005 + Math.random() * 0.02,
  }));
  const clouds = Array.from({length: 5}, () => ({
    x: Math.random() * W,
    y: Math.random() * H,
    r: 120 + Math.random() * 200,
    hue: 260 + Math.random() * 60,
    alpha: 0.015 + Math.random() * 0.025,
    vx: (Math.random() - 0.5) * 0.08,
    vy: (Math.random() - 0.5) * 0.08,
  }));
  function draw() {
    bgCtx.clearRect(0, 0, W, H);
    clouds.forEach(c => {
      c.x += c.vx; c.y += c.vy;
      if (c.x < -c.r) c.x = W + c.r;
      if (c.x > W + c.r) c.x = -c.r;
      if (c.y < -c.r) c.y = H + c.r;
      if (c.y > H + c.r) c.y = -c.r;
      const grad = bgCtx.createRadialGradient(c.x, c.y, 0, c.x, c.y, c.r);
      grad.addColorStop(0, `hsla(${c.hue},80%,60%,${c.alpha})`);
      grad.addColorStop(1, 'transparent');
      bgCtx.fillStyle = grad;
      bgCtx.beginPath();
      bgCtx.arc(c.x, c.y, c.r, 0, Math.PI * 2);
      bgCtx.fill();
    });
    stars.forEach(s => {
      s.twinkle += s.speed;
      const a = s.alpha * (0.6 + Math.sin(s.twinkle) * 0.4);
      bgCtx.beginPath();
      bgCtx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
      bgCtx.fillStyle = `rgba(200,180,255,${a})`;
      bgCtx.fill();
    });
    bgAnimFrame = requestAnimationFrame(draw);
  }
  draw();
}

function startCyberGrid() {
  stopBgAnimation();
  const W = bgCanvas.width = window.innerWidth;
  const H = bgCanvas.height = window.innerHeight;

  // Falling vertical streaks (like rain)
  const streaks = Array.from({length: 60}, () => ({
    x: Math.random() * W,
    y: Math.random() * H,
    len: 20 + Math.random() * 80,
    speed: 1.5 + Math.random() * 3,
    alpha: 0.2 + Math.random() * 0.5,
    width: Math.random() > 0.8 ? 1.5 : 0.5,
    color: Math.random() > 0.7 ? '180,100,255' : '80,120,255',
  }));

  // Glowing rectangles (city building outlines)
  const rects = Array.from({length: 10}, () => ({
    x: Math.random() * W,
    y: Math.random() * H,
    w: 60 + Math.random() * 180,
    h: 40 + Math.random() * 120,
    alpha: 0.03 + Math.random() * 0.07,
    pulse: Math.random() * Math.PI * 2,
    pulseSpeed: 0.005 + Math.random() * 0.01,
    color: Math.random() > 0.5 ? '100,80,255' : '80,160,255',
  }));

  // Particle clusters (glowing dots)
  const clusters = Array.from({length: 5}, () => ({
    x: Math.random() * W,
    y: Math.random() * H,
    particles: Array.from({length: 18}, () => ({
      ox: (Math.random() - 0.5) * 80,
      oy: (Math.random() - 0.5) * 80,
      r: 0.5 + Math.random() * 2,
      alpha: 0.3 + Math.random() * 0.6,
      pulse: Math.random() * Math.PI * 2,
      speed: 0.02 + Math.random() * 0.04,
    })),
    vx: (Math.random() - 0.5) * 0.2,
    vy: (Math.random() - 0.5) * 0.2,
  }));

  // Horizontal scan lines
  const scanLines = Array.from({length: 6}, () => ({
    y: Math.random() * H,
    speed: 0.3 + Math.random() * 0.6,
    alpha: 0.1 + Math.random() * 0.2,
    width: W * (0.3 + Math.random() * 0.5),
    x: Math.random() * W,
    dir: Math.random() > 0.5 ? 1 : -1,
  }));

  function draw() {
    // Dark fade trail
    bgCtx.fillStyle = 'rgba(0,0,8,0.18)';
    bgCtx.fillRect(0, 0, W, H);

    // Draw glowing rectangles
    rects.forEach(r => {
      r.pulse += r.pulseSpeed;
      const a = r.alpha * (0.6 + Math.sin(r.pulse) * 0.4);
      bgCtx.strokeStyle = `rgba(${r.color},${a})`;
      bgCtx.lineWidth = 0.8;
      bgCtx.shadowColor = `rgba(${r.color},0.4)`;
      bgCtx.shadowBlur = 8;
      bgCtx.strokeRect(r.x, r.y, r.w, r.h);
      // Corner accents
      const cs = 10;
      bgCtx.strokeStyle = `rgba(${r.color},${a * 2})`;
      bgCtx.lineWidth = 1.5;
      [[r.x, r.y], [r.x+r.w, r.y], [r.x, r.y+r.h], [r.x+r.w, r.y+r.h]].forEach(([cx, cy]) => {
        bgCtx.beginPath();
        bgCtx.moveTo(cx - (cx > r.x ? cs : -cs), cy);
        bgCtx.lineTo(cx, cy);
        bgCtx.lineTo(cx, cy - (cy > r.y ? cs : -cs));
        bgCtx.stroke();
      });
      bgCtx.shadowBlur = 0;
    });

    // Draw falling streaks
    streaks.forEach(s => {
      s.y += s.speed;
      if (s.y > H + s.len) { s.y = -s.len; s.x = Math.random() * W; }
      const grad = bgCtx.createLinearGradient(s.x, s.y - s.len, s.x, s.y);
      grad.addColorStop(0, `rgba(${s.color},0)`);
      grad.addColorStop(0.6, `rgba(${s.color},${s.alpha * 0.5})`);
      grad.addColorStop(1, `rgba(${s.color},${s.alpha})`);
      bgCtx.beginPath();
      bgCtx.moveTo(s.x, s.y - s.len);
      bgCtx.lineTo(s.x, s.y);
      bgCtx.strokeStyle = grad;
      bgCtx.lineWidth = s.width;
      bgCtx.shadowColor = `rgba(${s.color},0.8)`;
      bgCtx.shadowBlur = 4;
      bgCtx.stroke();
      bgCtx.shadowBlur = 0;
      // Bright head dot
      bgCtx.beginPath();
      bgCtx.arc(s.x, s.y, s.width + 0.5, 0, Math.PI * 2);
      bgCtx.fillStyle = `rgba(${s.color},${s.alpha})`;
      bgCtx.fill();
    });

    // Draw particle clusters
    clusters.forEach(c => {
      c.x += c.vx; c.y += c.vy;
      if (c.x < 0 || c.x > W) c.vx *= -1;
      if (c.y < 0 || c.y > H) c.vy *= -1;
      c.particles.forEach(p => {
        p.pulse += p.speed;
        const a = p.alpha * (0.4 + Math.sin(p.pulse) * 0.6);
        const px = c.x + p.ox;
        const py = c.y + p.oy;
        const grad = bgCtx.createRadialGradient(px, py, 0, px, py, p.r * 3);
        grad.addColorStop(0, `rgba(160,120,255,${a})`);
        grad.addColorStop(0.5, `rgba(100,80,255,${a * 0.5})`);
        grad.addColorStop(1, 'transparent');
        bgCtx.beginPath();
        bgCtx.arc(px, py, p.r * 3, 0, Math.PI * 2);
        bgCtx.fillStyle = grad;
        bgCtx.fill();
      });
    });

    // Draw horizontal scan lines
    scanLines.forEach(sl => {
      sl.x += sl.speed * sl.dir;
      if (sl.x > W + sl.width) sl.x = -sl.width;
      if (sl.x < -sl.width) sl.x = W + sl.width;
      const grad = bgCtx.createLinearGradient(sl.x, sl.y, sl.x + sl.width, sl.y);
      grad.addColorStop(0, 'transparent');
      grad.addColorStop(0.3, `rgba(100,80,255,${sl.alpha})`);
      grad.addColorStop(0.7, `rgba(100,80,255,${sl.alpha})`);
      grad.addColorStop(1, 'transparent');
      bgCtx.beginPath();
      bgCtx.moveTo(sl.x, sl.y);
      bgCtx.lineTo(sl.x + sl.width, sl.y);
      bgCtx.strokeStyle = grad;
      bgCtx.lineWidth = 0.8;
      bgCtx.stroke();
    });

    bgAnimFrame = requestAnimationFrame(draw);
  }
  draw();
}

function startNatureLeaves() {
  stopBgAnimation();
  const W = bgCanvas.width = window.innerWidth;
  const H = bgCanvas.height = window.innerHeight;

  // Fixed corner/edge branches — big and prominent like the reference image
  const branches = [
    // Bottom left — large branch coming from corner
    { x: -20, y: H + 20, rotation: -0.6, scale: 3.5, corner: true },
    // Top right — large branch from top right corner
    { x: W + 20, y: -20, rotation: Math.PI + 0.5, scale: 3.0, corner: true },
    // Top left — smaller accent
    { x: -10, y: 80, rotation: -0.2, scale: 2.2, corner: true },
    // Bottom right — medium accent
    { x: W + 10, y: H - 60, rotation: Math.PI + 0.8, scale: 2.5, corner: true },
  ].map(b => ({
    ...b,
    alpha: 0,
    targetAlpha: 0.35 + Math.random() * 0.15,
    fadeSpeed: 0.004,
    sway: Math.random() * Math.PI * 2,
    swaySpeed: 0.002 + Math.random() * 0.003,
    swayAmt: 0.015,
    drawn: 0,
    drawSpeed: 0.003,
    delay: Math.floor(Math.random() * 40),
    timer: 0,
  }));

  // Floating spores
  const spores = Array.from({length: 25}, () => ({
    x: Math.random() * W,
    y: Math.random() * H,
    r: 1 + Math.random() * 2.5,
    vy: -(0.1 + Math.random() * 0.25),
    vx: (Math.random() - 0.5) * 0.15,
    alpha: 0.08 + Math.random() * 0.18,
    pulse: Math.random() * Math.PI * 2,
    pulseSpeed: 0.008 + Math.random() * 0.015,
  }));

  function drawLeaf(ctx, x, y, len, angle, alpha) {
    if (len < 2) return;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle);
    ctx.globalAlpha = alpha;
    ctx.strokeStyle = '#4a9e6b';
    ctx.lineWidth = 1.2;
    ctx.shadowColor = 'rgba(74,158,107,0.5)';
    ctx.shadowBlur = 6;
    // Leaf outline
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.bezierCurveTo(len * 0.4, -len * 0.28, len * 0.8, -len * 0.22, len, 0);
    ctx.bezierCurveTo(len * 0.8, len * 0.22, len * 0.4, len * 0.28, 0, 0);
    ctx.stroke();
    // Center vein
    ctx.globalAlpha = alpha * 0.6;
    ctx.lineWidth = 0.7;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(len * 0.88, 0);
    ctx.stroke();
    // Side veins
    for (let i = 1; i <= 4; i++) {
      const vx = len * (i * 0.18);
      const vlen = len * 0.14;
      ctx.globalAlpha = alpha * 0.35;
      ctx.lineWidth = 0.5;
      ctx.beginPath();
      ctx.moveTo(vx, 0);
      ctx.lineTo(vx + vlen, -vlen * 0.9);
      ctx.moveTo(vx, 0);
      ctx.lineTo(vx + vlen, vlen * 0.9);
      ctx.stroke();
    }
    ctx.shadowBlur = 0;
    ctx.restore();
  }

  function drawBranch(ctx, branch) {
    const { x, y, scale, rotation, alpha, drawn, sway, swayAmt, swaySpeed } = branch;
    if (alpha <= 0.005) return;
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(rotation + Math.sin(sway) * swayAmt);

    const stemLen = 140 * scale;
    const progress = drawn;

    // Main thick stem
    ctx.globalAlpha = alpha * 0.9;
    ctx.strokeStyle = '#2d6644';
    ctx.lineWidth = 2 * scale * 0.4;
    ctx.shadowColor = 'rgba(45,102,68,0.4)';
    ctx.shadowBlur = 6;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.quadraticCurveTo(stemLen * 0.3, -stemLen * 0.1, stemLen * progress, -stemLen * 0.05 * progress);
    ctx.stroke();
    ctx.shadowBlur = 0;

    // Leaf placement along stem
    const leafDefs = [
      { t: 0.12, angle: -0.7, len: 55 * scale },
      { t: 0.22, angle: 0.6,  len: 65 * scale },
      { t: 0.32, angle: -0.8, len: 72 * scale },
      { t: 0.42, angle: 0.5,  len: 68 * scale },
      { t: 0.52, angle: -0.6, len: 75 * scale },
      { t: 0.62, angle: 0.7,  len: 60 * scale },
      { t: 0.72, angle: -0.5, len: 55 * scale },
      { t: 0.82, angle: 0.4,  len: 45 * scale },
      { t: 0.92, angle: -0.4, len: 35 * scale },
    ];

    leafDefs.forEach(l => {
      if (progress < l.t) return;
      const leafP = Math.min(1, (progress - l.t) / 0.12);
      // Calculate position along curved stem
      const t = l.t;
      const lx = stemLen * t * leafP;
      const ly = -stemLen * 0.05 * t;
      // Sub stem
      ctx.globalAlpha = alpha * leafP * 0.7;
      ctx.strokeStyle = '#2d6644';
      ctx.lineWidth = 0.8 * scale * 0.5;
      ctx.beginPath();
      ctx.moveTo(lx, ly);
      const subLen = 18 * scale * leafP;
      ctx.lineTo(lx + Math.cos(l.angle) * subLen, ly + Math.sin(l.angle) * subLen);
      ctx.stroke();
      drawLeaf(
        ctx,
        lx + Math.cos(l.angle) * subLen,
        ly + Math.sin(l.angle) * subLen,
        l.len * leafP,
        l.angle,
        alpha * leafP * 0.85
      );
    });

    ctx.restore();
  }

  function draw() {
    bgCtx.clearRect(0, 0, W, H);

    branches.forEach(b => {
      b.timer++;
      if (b.timer < b.delay) return;
      if (b.drawn < 1) b.drawn = Math.min(1, b.drawn + b.drawSpeed);
      if (b.alpha < b.targetAlpha) b.alpha = Math.min(b.targetAlpha, b.alpha + b.fadeSpeed);
      b.sway += b.swaySpeed;
      drawBranch(bgCtx, b);
    });

    spores.forEach(s => {
      s.x += s.vx;
      s.y += s.vy;
      s.pulse += s.pulseSpeed;
      if (s.y < -5) { s.y = H + 5; s.x = Math.random() * W; }
      const a = s.alpha * (0.4 + Math.sin(s.pulse) * 0.6);
      bgCtx.beginPath();
      bgCtx.arc(s.x, s.y, s.r, 0, Math.PI * 2);
      bgCtx.fillStyle = `rgba(74,158,107,${a})`;
      bgCtx.shadowColor = `rgba(74,158,107,${a * 0.5})`;
      bgCtx.shadowBlur = 6;
      bgCtx.fill();
      bgCtx.shadowBlur = 0;
    });

    bgAnimFrame = requestAnimationFrame(draw);
  }
  draw();
}

function initBgAnimation() {
  if (isMinimal() || reduceMotion()) { stopBgAnimation(); return; }
  const theme = S && S.theme ? S.theme : '';
  if (theme === 'bloodpact')      startEmbers();
  else if (theme === 'sovereign') startGoldDust();
  else if (theme === 'ember')     startSakura();
  else if (theme === 'phantom')   startMatrixRain();
  else if (theme === 'void')      startNebula();
  else if (theme === 'axiom')     startCyberGrid();
  else if (theme === 'wilds')     startNatureLeaves();
  else stopBgAnimation();
}

let _axiomCardTimer = null;
let _axiomRafId = null;
let _axiomNumberCache = {};

function applyAxiomEffects() {
  const isAxiom = S && S.theme === 'axiom' && !isMinimal();
  const body = document.body;
  if (isAxiom) {
    body.classList.add('axiom-active');
    _startAxiomCardFlash();
    _startAxiomNumberGlitch();
  } else {
    body.classList.remove('axiom-active');
    stopAxiomEffects();
  }
}

function stopAxiomEffects() {
  if (_axiomCardTimer) { clearTimeout(_axiomCardTimer); _axiomCardTimer = null; }
  if (_axiomRafId) { cancelAnimationFrame(_axiomRafId); _axiomRafId = null; }
  _axiomNumberCache = {};
  document.querySelectorAll('.axiom-arc-flash').forEach(el => el.classList.remove('axiom-arc-flash'));
}

function _startAxiomCardFlash() {
  if (_axiomCardTimer) { clearTimeout(_axiomCardTimer); _axiomCardTimer = null; }
  function flashRandom() {
    if (!S || S.theme !== 'axiom') return;
    const cards = document.querySelectorAll('.card');
    if (cards.length) {
      const card = cards[Math.floor(Math.random() * cards.length)];
      card.classList.remove('axiom-arc-flash');
      void card.offsetWidth;
      card.classList.add('axiom-arc-flash');
      setTimeout(() => card.classList.remove('axiom-arc-flash'), 400);
    }
    _axiomCardTimer = setTimeout(flashRandom, 1500 + Math.random() * 3000);
  }
  _axiomCardTimer = setTimeout(flashRandom, 1000);
}

function _startAxiomNumberGlitch() {
  if (_axiomRafId) { cancelAnimationFrame(_axiomRafId); _axiomRafId = null; }
  const targets = ['#top-gold', '#top-xp', '#top-level', '.top-gold', '.top-xp', '.top-lv'];
  function checkNumbers() {
    if (!S || S.theme !== 'axiom') { _axiomRafId = null; return; }
    targets.forEach(sel => {
      const el = document.querySelector(sel);
      if (!el) return;
      const val = el.textContent;
      if (_axiomNumberCache[sel] !== undefined && _axiomNumberCache[sel] !== val) {
        el.classList.remove('axiom-glitch');
        void el.offsetWidth;
        el.classList.add('axiom-glitch');
        setTimeout(() => el.classList.remove('axiom-glitch'), 400);
      }
      _axiomNumberCache[sel] = val;
    });
    _axiomRafId = requestAnimationFrame(checkNumbers);
  }
  _axiomRafId = requestAnimationFrame(checkNumbers);
}

// ─── PHANTOM EFFECTS ──────────────────────────────────────────────────────────
let _phantomTrailActive = false;
let _phantomFlickerTimer = null;
const PHANTOM_CHARS = 'アイウエオカキクケコ0123456789ABCDEF@#$%&';

function applyPhantomEffects() {
  if (S && S.theme === 'phantom' && !isMinimal()) startPhantomEffects();
  else stopPhantomEffects();
}

function startPhantomEffects() {
  document.body.classList.add('phantom-active');
  _startPhantomCursorTrail();
  _startPhantomFlicker();
}

function stopPhantomEffects() {
  document.body.classList.remove('phantom-active');
  _phantomTrailActive = false;
  document.removeEventListener('mousemove', _phantomMouseMove);
  if (_phantomFlickerTimer) { clearTimeout(_phantomFlickerTimer); _phantomFlickerTimer = null; }
  document.querySelectorAll('.phantom-trail, .phantom-flicker-char').forEach(el => el.remove());
}

function _startPhantomCursorTrail() {
  _phantomTrailActive = true;
  document.removeEventListener('mousemove', _phantomMouseMove);
  document.addEventListener('mousemove', _phantomMouseMove);
}

function _phantomMouseMove(e) {
  if (!_phantomTrailActive || !S || S.theme !== 'phantom') {
    document.removeEventListener('mousemove', _phantomMouseMove);
    _phantomTrailActive = false;
    return;
  }
  if (!e.target.closest('.card')) return;
  const dot = document.createElement('div');
  dot.className = 'phantom-trail';
  dot.style.left = (e.clientX - 3) + 'px';
  dot.style.top  = (e.clientY - 3) + 'px';
  document.body.appendChild(dot);
  setTimeout(() => dot.remove(), 600);
}

function _startPhantomFlicker() {
  if (_phantomFlickerTimer) clearTimeout(_phantomFlickerTimer);
  function spawnChar() {
    if (!S || S.theme !== 'phantom') return;
    const existing = document.querySelectorAll('.phantom-flicker-char').length;
    if (existing < 4) {
      const char = document.createElement('div');
      char.className = 'phantom-flicker-char';
      char.textContent = PHANTOM_CHARS[Math.floor(Math.random() * PHANTOM_CHARS.length)];
      char.style.left = (Math.random() * window.innerWidth) + 'px';
      char.style.top  = (Math.random() * window.innerHeight) + 'px';
      document.body.appendChild(char);
      setTimeout(() => char.remove(), 1500);
    }
    _phantomFlickerTimer = setTimeout(spawnChar, 1200 + Math.random() * 2000);
  }
  _phantomFlickerTimer = setTimeout(spawnChar, 1000);
}

function phantomDecodeElement(el) {
  if (!S || S.theme !== 'phantom' || isMinimal() || !el) return;
  const original = el.textContent;
  let frame = 0;
  const totalFrames = 12;
  el.classList.add('phantom-decode');
  const interval = setInterval(() => {
    if (frame >= totalFrames) {
      el.textContent = original;
      el.classList.remove('phantom-decode');
      clearInterval(interval);
      return;
    }
    const resolved = Math.floor((frame / totalFrames) * original.length);
    el.textContent = original.split('').map((c, i) => {
      if (i < resolved || c === ' ') return c;
      return PHANTOM_CHARS[Math.floor(Math.random() * PHANTOM_CHARS.length)];
    }).join('');
    frame++;
  }, 40);
}

// ─── WEEKLY PLANNER ───────────────────────────────────────────────────────────
function getTodayShort() {
  return new Date().toLocaleDateString('en-US', { weekday: 'short' }).slice(0, 3);
}

function addPlanTask(day) {
  const input = document.getElementById('plan-input-' + day);
  const timeInput = document.getElementById('plan-time-' + day);
  if (!input || !input.value.trim()) return;
  S.weekPlan[day].push({
    id: nanoid(),
    text: sanitizeText(input.value, 160),
    time: timeInput ? timeInput.value.trim() : '',
    done: false,
    createdAt: today()
  });
  input.value = '';
  if (timeInput) timeInput.value = '';
  openPlanDays.add(day);
  save();
  renderPlanner();
  renderTodayPlan();
  renderFocusToday();
}

function togglePlanTask(day, id) {
  const task = S.weekPlan[day].find(t => t.id === id);
  if (!task) return;
  if (!task.done) {
    task.done = true;
    task.completedAt = today();
    const awardedXp = awardXp(25, 'Task complete', null, false);
    const gold = 5;
    S.gold += gold;
    addRewardEntry('plan', id, { xp: awardedXp, gold });
    recordActivityEvent('plan', id);
    const rec = S.dayRecords.find(record => record.date === today());
    if (rec) rec.xpEarned += awardedXp;
    toast(isFocusMode() ? 'Task complete.' : 'Task done! +25 XP +5 gold', 'xp');
  } else {
    task.done = false;
    const completedDate = task.completedAt || today();
    const reversed = revokeReward('plan', id, completedDate);
    removeActivityEvent('plan', id, completedDate);
    const rec = S.dayRecords.find(record => record.date === completedDate);
    if (rec && reversed) rec.xpEarned = Math.max(0, rec.xpEarned - reversed.xp);
    delete task.completedAt;
  }
  openPlanDays.add(day);
  save();
  renderPlanner();
  renderTodayPlan();
  renderFocusToday();
  renderTopBar();
  renderCharacter();
  renderLevel();
  renderAvatarShop();
}

function deletePlanTask(day, id) {
  const task = S.weekPlan[day].find(item => item.id === id);
  if (task && task.done) {
    const completedDate = task.completedAt || today();
    const reversed = revokeReward('plan', id, completedDate);
    removeActivityEvent('plan', id, completedDate);
    const rec = S.dayRecords.find(record => record.date === completedDate);
    if (rec && reversed) rec.xpEarned = Math.max(0, rec.xpEarned - reversed.xp);
  }
  S.weekPlan[day] = S.weekPlan[day].filter(t => t.id !== id);
  openPlanDays.add(day);
  save();
  renderPlanner();
  renderTodayPlan();
  renderFocusToday();
  renderTopBar();
  renderCharacter();
  renderLevel();
  renderAvatarShop();
}

function togglePlanDay(day) {
  const content = document.getElementById('plan-day-' + day);
  const chevron = document.getElementById('plan-chevron-' + day);
  if (!content) return;
  const isOpen = content.style.display !== 'none';
  content.style.display = isOpen ? 'none' : 'block';
  if (isOpen) openPlanDays.delete(day); else openPlanDays.add(day);
  if (chevron) chevron.textContent = isOpen ? '▸' : '▾';
  const button = content.previousElementSibling;
  if (button) button.setAttribute('aria-expanded', String(!isOpen));
}

function renderPlanner() {
  const el = document.getElementById('planner-card');
  if (!el) return;
  const days = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
  const todayShort = getTodayShort();
  if (!plannerExpandedInitialized) {
    openPlanDays.add(todayShort);
    plannerExpandedInitialized = true;
  }
  const dayFull = { Mon:'Monday', Tue:'Tuesday', Wed:'Wednesday', Thu:'Thursday', Fri:'Friday', Sat:'Saturday', Sun:'Sunday' };

  const daysHTML = days.map(day => {
    const tasks = S.weekPlan[day] || [];
    const done = tasks.filter(t => t.done).length;
    const isToday = day === todayShort;
    const isOpen = openPlanDays.has(day);
    const pct = tasks.length ? Math.round(done / tasks.length * 100) : 0;

    const tasksHTML = tasks.length
      ? tasks.map(t => `
          <div style="display:flex;align-items:center;gap:8px;padding:6px 0;border-bottom:0.5px solid var(--border2)">
            <button type="button" class="chk ${t.done ? 'done' : ''}" onclick="togglePlanTask('${day}','${t.id}')" aria-label="${t.done ? 'Mark incomplete' : 'Complete'} task: ${escapeHtml(t.text)}" aria-pressed="${t.done}">
              ${t.done ? '✓' : ''}
            </button>
            <div style="flex:1">
              <span style="font-size:13px;color:${t.done ? 'var(--dim)' : 'var(--text)'};text-decoration:${t.done ? 'line-through' : 'none'}">${escapeHtml(t.text)}</span>
              ${t.time ? `<span style="font-size:11px;color:var(--blue);margin-left:6px">${escapeHtml(t.time)}</span>` : ''}
            </div>
            <button type="button" onclick="deletePlanTask('${day}','${t.id}')" aria-label="Delete ${escapeHtml(t.text)}" style="cursor:pointer;background:none;border:none;color:var(--dim);font-size:16px;padding:8px" title="Delete">✕</button>
          </div>`).join('')
      : `<div style="font-size:11px;color:var(--dim);padding:8px 0">No tasks yet</div>`;

    return `
      <div style="border:0.5px solid ${isToday ? 'rgba(0,212,255,0.3)' : 'var(--border2)'};border-radius:8px;overflow:hidden;margin-bottom:6px;
        ${isToday ? 'box-shadow:0 0 10px rgba(0,212,255,0.06)' : ''}">
        <button type="button" onclick="togglePlanDay('${day}')" aria-expanded="${isOpen}" aria-controls="plan-day-${day}" style="width:100%;font-family:inherit;color:inherit;border:none;display:flex;align-items:center;justify-content:space-between;text-align:left;
          padding:10px 12px;cursor:pointer;background:${isToday ? 'rgba(0,212,255,0.04)' : 'var(--s2)'};user-select:none">
          <div style="display:flex;align-items:center;gap:8px">
            <span id="plan-chevron-${day}" style="color:var(--blue);font-size:11px">${isOpen ? '▾' : '▸'}</span>
            <span style="font-size:11px;font-weight:600;color:${isToday ? 'var(--blue)' : 'var(--text)'}">${dayFull[day]}</span>
            ${isToday ? `<span style="font-size:8px;padding:2px 6px;background:rgba(0,212,255,0.12);color:var(--blue);border-radius:4px;letter-spacing:.06em">TODAY</span>` : ''}
          </div>
          <div style="display:flex;align-items:center;gap:8px">
            ${tasks.length ? `
              <div style="width:50px;height:3px;background:var(--s3);border-radius:2px;overflow:hidden">
                <div style="width:${pct}%;height:100%;background:var(--blue);border-radius:2px;transition:width .3s"></div>
              </div>
              <span style="font-size:9px;color:var(--muted)">${done}/${tasks.length}</span>` : ''}
          </div>
        </button>
        <div id="plan-day-${day}" style="display:${isOpen ? 'block' : 'none'};padding:8px 12px">
          ${tasksHTML}
          <div class="plan-task-composer">
            <input id="plan-time-${day}" type="time"
              style="width:90px;background:var(--s3);border:0.5px solid var(--border);border-radius:5px;padding:5px 7px;color:var(--text);font-size:10px;font-family:inherit"/>
            <input id="plan-input-${day}" type="text" placeholder="Add task..."
              style="flex:1;background:var(--s3);border:0.5px solid var(--border);border-radius:5px;padding:5px 8px;color:var(--text);font-size:11px;font-family:inherit"
              onkeydown="if(event.key==='Enter') addPlanTask('${day}')"/>
            <button class="btn btn-primary" style="font-size:9px;padding:5px 10px" onclick="addPlanTask('${day}')">+ ADD</button>
          </div>
        </div>
      </div>`;
  }).join('');

  const totalTasks = days.reduce((s, d) => s + (S.weekPlan[d]||[]).length, 0);
  const totalDone = days.reduce((s, d) => s + (S.weekPlan[d]||[]).filter(t=>t.done).length, 0);

  el.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px">
      <div>
        <div class="card-label">YOUR WEEK</div>
        <div style="font-size:10px;color:var(--muted);margin-top:2px">Monday to Sunday · ${totalDone}/${totalTasks} tasks done this week</div>
      </div>
      <div style="font-size:10px;color:var(--blue)">${totalTasks ? Math.round(totalDone/totalTasks*100) : 0}% complete</div>
    </div>
    ${daysHTML}`;
}

// ─── BOOT ─────────────────────────────────────────────────────────────────────
async function bootstrapApp() {
  const pendingState = S;
  if (window.electron?.onAuthChanged) {
    window.electron.onAuthChanged(async payload => {
      [document.getElementById('google-signin-btn'), document.getElementById('account-sync-btn')]
        .filter(Boolean).forEach(button => { button.disabled = false; });
      if (!payload?.success) {
        setAuthMessage(payload?.error || 'Google sign-in failed.', true);
        return;
      }
      if (payload.event === 'SIGNED_OUT' && !payload.user) {
        if (explicitSignOutInProgress || accountDeletionInProgress) return;
        if (migrationInProgress) {
          authTransitionGeneration += 1;
          if (migrationChoiceResolver) resolveMigrationChoice('cancel');
          const pendingTransition = activeAuthTransitionPromise;
          if (pendingTransition) {
            try { await pendingTransition; } catch {}
            await Promise.resolve();
          }
          if (activeAuthTransitionUserId) return;
        }
        if (!currentAuthUser && activeStorageKey === PENDING_KEY) return;
        currentAuthUser = null;
        handledAuthUserId = '';
        tutorialAutoStartUser = '';
        setActiveStorageUser(null);
        localStorage.removeItem(ACTIVE_ACCOUNT_KEY);
        localStorage.removeItem('kairo_has_account');
        const guestDiskState = await loadFromDisk();
        S = guestDiskState || loadStateFromStorageKey(PENDING_KEY) || defaultState();
        normalizeStateInPlace();
        returningLogin = false;
        if (S.setupDone) {
          document.getElementById('setup').style.display = 'none';
          setSetupBackgroundInert(false);
          initApp();
        } else {
          setupStep = 0;
          document.getElementById('setup').style.display = 'flex';
          if (!restoreOnboardingDraft()) renderSetupStep();
        }
        toast('Your cloud session ended. The local guest profile is active.', 'ach');
        return;
      }
      await completeAuthenticatedSession(payload.user);
    });
  }

  // An auth event can land while we are awaiting the status call below. Record
  // the transition generation first so a stale snapshot never overwrites a
  // session that arrived (and was fully handled) in the meantime.
  const bootstrapGeneration = authTransitionGeneration;
  let authStatus = { success: true, configured: false, user: null };
  if (window.electron?.authStatus) {
    try { authStatus = await window.electron.authStatus(); } catch {}
  }
  authConfigured = !!authStatus?.configured;

  if (authTransitionGeneration !== bootstrapGeneration) {
    // An auth event took over. Let it settle; both its success path and its
    // guest-fallback path boot the UI themselves.
    if (activeAuthTransitionPromise) {
      try { await activeAuthTransitionPromise; } catch {}
    }
    if (currentAuthUser?.id || initApp._started) return;
    // Transition ended without an account and nothing booted yet: continue with
    // the live (already reset) auth state rather than the stale snapshot.
  } else {
    currentAuthUser = authStatus?.user || null;
  }

  if (currentAuthUser?.id) {
    const accountBrowserState = loadStateFromStorageKey(userStorageKey(currentAuthUser.id));
    const rememberedAccountId = localStorage.getItem(ACTIVE_ACCOUNT_KEY);
    const legacyKnownAccount = localStorage.getItem('kairo_has_account') === '1' && !!accountBrowserState;
    const accountSessionIsKnown = !!accountBrowserState
      && (rememberedAccountId === currentAuthUser.id || legacyKnownAccount);
    if (authStatus?.justSignedIn === true || !accountSessionIsKnown) {
      setActiveStorageUser(null);
      S = pendingState || loadStateFromStorageKey(PENDING_KEY) || defaultState();
      await completeAuthenticatedSession(currentAuthUser);
      return;
    }
    await resumeAuthenticatedSession(currentAuthUser, accountBrowserState);
    return;
  }

  handledAuthUserId = '';
  localStorage.removeItem(ACTIVE_ACCOUNT_KEY);
  setActiveStorageUser(null);
  const pendingDiskState = await loadFromDisk();
  S = pendingDiskState || load() || defaultState();
  if (S.setupDone) {
    normalizeStateInPlace();
    initApp();
    return;
  }
  if (!restoreOnboardingDraft()) setupStep = 0;
  renderSetupStep();
  initApp();
}

bootstrapApp();
