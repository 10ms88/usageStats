// Категории программ по умолчанию. Родитель может поменять категорию на странице.
// Ключ — имя exe в нижнем регистре.

export const CATEGORIES = {
  games: 'Игры',
  browsers: 'Браузеры',
  messengers: 'Общение',
  video: 'Видео и музыка',
  study: 'Учёба и работа',
  other: 'Другое',
  system: 'Системные (скрыты)',
};

const KNOWN = {
  games: [
    'minecraft.exe', 'minecraftlauncher.exe', 'minecraft.windows.exe', 'javaw.exe', 'robloxplayerbeta.exe', 'robloxstudiobeta.exe',
    'steam.exe', 'epicgameslauncher.exe', 'fortniteclient-win64-shipping.exe', 'cs2.exe', 'dota2.exe', 'gta5.exe',
    'valorant.exe', 'valorant-win64-shipping.exe', 'leagueclient.exe', 'league of legends.exe', 'genshinimpact.exe',
    'brawlhalla.exe', 'terraria.exe', 'among us.exe', 'battle.net.exe', 'overwatch.exe', 'r5apex.exe', 'wot.exe',
    'worldoftanks.exe', 'tlauncher.exe', 'standoff2.exe', 'rocketleague.exe',
  ],
  browsers: ['chrome.exe', 'msedge.exe', 'firefox.exe', 'opera.exe', 'browser.exe', 'brave.exe', 'vivaldi.exe', 'iexplore.exe', 'atom.exe'],
  messengers: ['telegram.exe', 'discord.exe', 'whatsapp.exe', 'viber.exe', 'skype.exe', 'max.exe', 'zoom.exe', 'teams.exe', 'ms-teams.exe', 'vk messenger.exe'],
  video: ['vlc.exe', 'spotify.exe', 'yandexmusic.exe', 'potplayermini64.exe', 'mpc-hc64.exe', 'obs64.exe', 'twitch.exe'],
  study: [
    'winword.exe', 'excel.exe', 'powerpnt.exe', 'onenote.exe', 'acrord32.exe', 'acrobat.exe', 'notepad.exe', 'code.exe',
    'pycharm64.exe', 'idea64.exe', 'python.exe', 'pythonw.exe', 'soffice.bin', 'scalc.exe', 'swriter.exe', 'geogebra.exe',
  ],
  system: [
    'explorer.exe', 'sihost.exe', 'taskhostw.exe', 'ctfmon.exe', 'runtimebroker.exe', 'searchhost.exe', 'searchapp.exe',
    'startmenuexperiencehost.exe', 'shellexperiencehost.exe', 'textinputhost.exe', 'dllhost.exe', 'conhost.exe',
    'smartscreen.exe', 'securityhealthsystray.exe', 'applicationframehost.exe', 'systemsettings.exe', 'widgets.exe',
    'phoneexperiencehost.exe', 'lockapp.exe', 'useroobebroker.exe', 'backgroundtaskhost.exe', 'dwm.exe', 'winlogon.exe',
    'fontdrvhost.exe', 'csrss.exe', 'svchost.exe', 'onedrive.exe', 'msedgewebview2.exe', 'crashpad_handler.exe',
    'gamebar.exe', 'gamebarftserver.exe', 'widgetservice.exe', 'nvcontainer.exe', 'rtkauduservice64.exe', 'igfxem.exe',
    'cmd.exe', 'werfault.exe', 'audiodg.exe', 'ngciso.exe', 'filecoauth.exe', 'microsoft.sharepoint.exe',
    'cef_server.exe', 'dfssearchservice.exe', 'hwmdccenter.exe', 'onedrive.sync.service.exe', 'fsnotifier.exe',
    'fsnotifier64.exe', 'node.exe', 'java.exe', 'openvpn-gui.exe', 'lightshot.exe', 'usagestats.exe', 'pc-agent.exe', 'everything.exe',
    'openvpn.exe', 'mbamessagecenter.exe', 'messagecenterui.exe', 'hwmdcui.exe', 'hwtransferstation.exe',
  ],
};

// Фоновые процессы без окна: службы, помощники, обновлялки, значки в трее.
// Их можно вернуть в отчёт, поменяв категорию на странице «Программы».
const BACKGROUND = /(service|svc|helper|updater|update|crashpad|crashhandler|crash_handler|crashreporter|crash_reporter|assistant|notify|subprocess|broker|daemon|agent|notifier|watcher|tray|server|launcherhelper|monitor|sync|webview|renderer|gpu-process|proxy|engine|runtime|setup|installer)[^\\]*\.exe$|\.tmp$|^(java|node|cmd|powershell|pwsh|conhost)\.exe$/i;

// То же по описанию из ресурсов exe («WPS Office service program», «Opera crash-reporter» …).
const BACKGROUND_PRODUCT = /\b(service|crash|assistant|subprocess|helper|updater|update|virtualization|notification|tray|daemon|runtime|host process)\b/i;

const BY_EXE = new Map(Object.entries(KNOWN).flatMap(([cat, list]) => list.map((exe) => [exe, cat])));

// Приложения айфона: «Быстрые команды» присылают название, под которым приложение подписано на экране.
const KNOWN_PHONE = {
  games: [
    'roblox', 'minecraft', 'brawl stars', 'clash royale', 'clash of clans', 'standoff 2', 'pubg mobile', 'free fire', 'among us!', 'among us',
    'genshin impact', 'geometry dash', 'subway surf', 'subway surfers', 'block blast!', 'toca world', 'fortnite', 'call of duty', 'steam',
  ],
  browsers: ['safari', 'chrome', 'google chrome', 'яндекс', 'яндекс браузер', 'yandex', 'google', 'firefox', 'opera', 'edge'],
  messengers: [
    'telegram', 'whatsapp', 'сообщения', 'messages', 'телефон', 'phone', 'facetime', 'max', 'viber', 'discord', 'vk', 'вконтакте',
    'vk мессенджер', 'instagram', 'snapchat', 'zoom',
  ],
  video: [
    'youtube', 'tiktok', 'rutube', 'vk видео', 'кинопоиск', 'twitch', 'музыка', 'music', 'яндекс музыка', 'youtube music', 'spotify',
    'likee', 'tv', 'netflix', 'иви', 'okko', 'capcut',
  ],
  study: ['заметки', 'notes', 'калькулятор', 'calculator', 'duolingo', 'фоксфорд', 'учи.ру', 'мэш', 'дневник.ру', 'книги', 'books', 'photomath', 'сферум', 'chatgpt'],
};
const BY_PHONE_APP = new Map(Object.entries(KNOWN_PHONE).flatMap(([cat, list]) => list.map((name) => [name, cat])));

/** Категория нового приложения айфона. «Быстрые команды» и «Настройки» не прячем: через них отключают учёт. */
export const defaultPhoneCategory = (name) => BY_PHONE_APP.get(name.toLowerCase()) ?? 'other';

/** Категория по умолчанию для новой программы. */
export function defaultCategory(exe, path, product) {
  const known = BY_EXE.get(exe);
  if (known) return known;
  if (product && BACKGROUND_PRODUCT.test(product)) return 'system';
  // всё из папки Windows — системное, кроме того, что явно перечислено выше
  if (path && /^[a-z]:\\windows\\/i.test(path)) return 'system';
  if (BACKGROUND.test(exe)) return 'system';
  return 'other';
}

export const isCategory = (c) => Object.hasOwn(CATEGORIES, c);
