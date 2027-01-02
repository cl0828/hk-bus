// Shared constants for Hong Kong Bus, MTR & Tram Routes (v7.0.3)
export const APP_VERSION = "v7.0.3";
export const APP_VERSION_DATE = "2027-01-02";
export const APP_VERSION_LABEL = `版本 ${APP_VERSION} · ${APP_VERSION_DATE}`;

// Cloudflare Worker CORS relay for Hong Kong Tramways live ETAs & notices (hybrid: auto-falls back to TD GTFS timetables)
export const TRAM_ETA_PROXY_URL = "https://hk-tram-proxy.remix940291.workers.dev";

export const DATA_CACHE_KEY = "hkbus-data-cache-v1"; // legacy localStorage key (migrated to IndexedDB)
export const FAV_KEY = "hkbus-favourites-v1";
export const FAV_COL_NAMES_KEY = "hkbus-fav-colnames-v1";
export const FAV_MAX = 10;
export const ALIGHT_KEY = "hkbus-alight-v1";
export const THEME_KEY = "hkbus-theme";
export const FARE_TYPE_KEY = "hkbus-fare-type";
export const CUSTOM_SAVED_KEY = "hkbus-custom-saved-v1";
export const BOARD_PIN_KEY = "hkbus-board-pins-v1";
export const STALE_ETA_KEY = "hkbus-stale-eta-v1";

export const LIVE_SEARCH_DEBOUNCE_MS = 300;

export const CO_LABEL = { KMB: "九巴", LWB: "龍運", CTB: "城巴", NLB: "嶼巴", MTRB: "港鐵巴士", TRAM: "電車", MTR: "港鐵" };

export const HK_HOLIDAYS = new Set([
  "2026-01-01", "2026-02-17", "2026-02-18", "2026-02-19", "2026-04-03", "2026-04-04",
  "2026-04-06", "2026-04-07", "2026-05-01", "2026-05-25", "2026-06-19", "2026-07-01",
  "2026-09-26", "2026-10-01", "2026-10-19", "2026-12-25", "2026-12-26",
  "2027-01-01", "2027-02-06", "2027-02-08", "2027-02-09", "2027-03-26", "2027-03-27",
  "2027-03-29", "2027-04-05", "2027-05-01", "2027-05-13", "2027-06-09", "2027-07-01",
  "2027-09-16", "2027-10-01", "2027-10-08", "2027-12-25", "2027-12-27",
]);

export const PEAK_DEFINITION_TC = "星期一至五上午 7:30–9:30 及下午 5:30–7:30（香港時間，公眾假期除外）";
export const PEAK_ADVICE_TC = "行程可能需要額外時間，巴士可能較擠迫，建議提早出發／預留額外時間。";
export const WEEKDAY_TC = ["星期日", "星期一", "星期二", "星期三", "星期四", "星期五", "星期六"];

export const FARE_TYPE_OPTIONS = [
  ["adult", "成人"],
  ["child", "小童"],
  ["elderly", "長者"],
];

export const PROJECTED_FARE_NOTE = "車費為預計金額（行程規劃已估算九巴／龍運／城巴八達通轉乘優惠及港鐵巴士免費接駁），以上車／出入閘時八達通讀卡機顯示為準";

export const RACECOURSE_ROUTES = new Set(["848", "868", "869", "872", "872X", "887", "888", "889", "891", "893"]);
export const RESIDENT_ROUTES = new Set(["331", "331S", "917", "918", "945"]);
export const SPECIAL_EXACT_ROUTES = new Set(["347", "388", "101R", "102R", "73S", "76S", "63R", "46R", "6R", "71P"]);

export const RACE_NOTE = "逢沙田賽馬日行走";
const FEST_NOTE = "清明節及重陽節期間特別服務";
const EVENT_NOTE = "活動散場特別服務";
const snap = (fare, noteTc, extra = null) => (extra ? { fare, noteTc, ...extra } : { fare, noteTc });

export const SPECIAL_SNAPSHOTS = {
  // Sha Tin / Happy Valley racecourse specials.
  "KMB|848": snap(34.7, RACE_NOTE), "KMB|868": snap(46.2, RACE_NOTE),
  "KMB|869": snap(55.3, RACE_NOTE), "KMB|872": snap(21.6, RACE_NOTE),
  "KMB|872X": snap(21.6, RACE_NOTE), "KMB|887": snap(21.6, RACE_NOTE),
  "KMB|888": snap(13.3, RACE_NOTE), "KMB|889": snap(34.7, RACE_NOTE),
  "KMB|891": snap(21.6, RACE_NOTE), "KMB|893": snap(46.8, RACE_NOTE),
  "KMB|101R": snap(19.2, "逢跑馬地賽馬日行走"),
  "KMB|102R": snap(19.2, "逢跑馬地賽馬日行走"),
  "CTB|101R": snap(19.2, "逢跑馬地賽馬日行走"),
  "CTB|102R": snap(19.2, "逢跑馬地賽馬日行走"),
  // Festival cemetery specials.
  "CTB|347": snap(11.5, FEST_NOTE), "CTB|388": snap(10.3, FEST_NOTE),
  "KMB|73S": snap(5.6, FEST_NOTE), "KMB|76S": snap(5.6, FEST_NOTE),
  // Event dispersal specials （紅館 / 啟德 / 博覽館 / 其他）.
  "KMB|36R": snap(20.1, EVENT_NOTE), "KMB|41R": snap(20.1, EVENT_NOTE),
  "KMB|87R": snap(20.1, EVENT_NOTE), "KMB|98R": snap(20.1, EVENT_NOTE),
  "KMB|215R": snap(20.1, EVENT_NOTE), "KMB|224R": snap(20.1, EVENT_NOTE),
  "KMB|259R": snap(25.6, EVENT_NOTE), "KMB|260R": snap(25.6, EVENT_NOTE),
  "KMB|269R": snap(28.4, EVENT_NOTE), "KMB|270R": snap(28.4, EVENT_NOTE),
  "KMB|271R": snap(24.4, EVENT_NOTE),
  "KMB|SP1": snap(15.4, EVENT_NOTE), "KMB|SP3": snap(25.6, EVENT_NOTE),
  "KMB|SP5A": snap(28.4, EVENT_NOTE), "KMB|SP6": snap(28.4, EVENT_NOTE),
  "KMB|SP7": snap(25.6, EVENT_NOTE), "KMB|SP10": snap(25.8, EVENT_NOTE),
  "KMB|X1": snap(6.1, EVENT_NOTE), "CTB|X1": snap(6.1, EVENT_NOTE),
  "KMB|X33": snap(26.4, EVENT_NOTE), "KMB|X36": snap(30.1, EVENT_NOTE),
  "KMB|X40": snap(37.0, EVENT_NOTE), "KMB|X43": snap(37.0, EVENT_NOTE),
  "KMB|X47": snap(37.0, EVENT_NOTE),
  "KMB|63R": snap(10.2, "特別日子服務"), "KMB|71P": snap(8.1, "特別日子服務"),
  "KMB|46R": snap(12.5, "軍營開放日特別服務"),
  "KMB|6R": snap(6.0, "軍營開放日特別服務"),
  // TD fares present in GeoJSON but unmatched in index.
  "KMB|101": snap(12.2, ""), "CTB|101": snap(12.2, ""),
  "KMB|116": snap(12.9, ""), "CTB|116": snap(12.9, ""),
  "KMB|948A": snap(20.8, ""), "KMB|948P": snap(20.8, ""),
  "KMB|948X": snap(20.8, ""),
  "KMB|A33": snap(15.7, ""), "LWB|A33": snap(15.7, ""),
  // Resident buses.
  "CTB|61R|O": snap(11.0, "居民巴士（NR61，不設現金及兩蚊優惠，公眾人士可乘搭）", { journeyMin: 25, rawSvc: "1111100,420,505" }),
  "CTB|61R|I": snap(11.0, "居民巴士（NR61，不設現金及兩蚊優惠，公眾人士可乘搭）", { journeyMin: 30, rawSvc: "1111100,1060,1120" }),
  "CTB|88R": snap(23.6, "居民巴士（NR88，非專利，不設兩蚊優惠，公眾人士可乘搭）", { journeyMin: 50 }),
  "KMB|331": snap(14.6, "居民巴士，住戶票價不同"),
  "KMB|331S": snap(15.3, "居民巴士，住戶票價不同"),
  "KMB|917": snap(37.0, "居民巴士，住戶票價不同"),
  "KMB|918": snap(37.0, "居民巴士，住戶票價不同"),
  "KMB|945|O": snap(27.5, "居民巴士，住戶票價不同"),
  "KMB|945|I": snap(25.5, "居民巴士，住戶票價不同"),
  // 87K after-midnight specials.
  "KMB|87K": snap(null, "特別班次：00:15、00:30、00:45、01:05（總站開出）"),
};

export const HKO_SIGNAL_TC = {
  WRAINA: "黃色暴雨警告信號", WRAINR: "紅色暴雨警告信號", WRAINB: "黑色暴雨警告信號",
  TC1: "一號戒備信號", TC3: "三號強風信號",
  TC8NE: "八號東北烈風或暴風信號", TC8NW: "八號西北烈風或暴風信號",
  TC8SE: "八號東南烈風或暴風信號", TC8SW: "八號西南烈風或暴風信號",
  TC9: "九號烈風或暴風風力增強信號", TC10: "十號颶風信號",
};

export const TRAFFIC_LABEL = {
  closure: "封路／改道",
  accident: "交通意外",
  weather: "天氣影響",
  congestion: "交通擠塞",
  other: "交通消息",
};

export const LEG_COLORS = ["#ff7a1a", "#38bdf8", "#a78bfa"];

export const HK_DISTRICT_CENTROIDS = [
  ["中西區", 22.281, 114.155], ["中西區", 22.286, 114.142],
  ["灣仔區", 22.277, 114.173], ["灣仔區", 22.28, 114.185],
  ["東區", 22.29, 114.2], ["東區", 22.279, 114.229], ["東區", 22.265, 114.237],
  ["南區", 22.247, 114.155], ["南區", 22.218, 114.212], ["南區", 22.26, 114.13],
  ["油尖旺區", 22.297, 114.172], ["油尖旺區", 22.313, 114.171], ["油尖旺區", 22.319, 114.169],
  ["深水埗區", 22.331, 114.162], ["深水埗區", 22.337, 114.148],
  ["九龍城區", 22.303, 114.182], ["九龍城區", 22.328, 114.191], ["九龍城區", 22.337, 114.176],
  ["黃大仙區", 22.342, 114.193], ["黃大仙區", 22.35, 114.2],
  ["觀塘區", 22.313, 114.226], ["觀塘區", 22.323, 114.208], ["觀塘區", 22.297, 114.237],
  ["荃灣區", 22.371, 114.114], ["荃灣區", 22.362, 114.1],
  ["屯門區", 22.391, 113.977], ["屯門區", 22.405, 113.965],
  ["元朗區", 22.444, 114.022], ["元朗區", 22.46, 114.0],
  ["北區", 22.501, 114.128], ["北區", 22.492, 114.139],
  ["大埔區", 22.449, 114.165],
  ["西貢區", 22.382, 114.27], ["西貢區", 22.315, 114.263],
  ["沙田區", 22.387, 114.195], ["沙田區", 22.425, 114.231],
  ["葵青區", 22.357, 114.13], ["葵青區", 22.35, 114.1],
  ["離島區", 22.289, 113.942], ["離島區", 22.264, 113.994], ["離島區", 22.208, 114.028], ["離島區", 22.255, 113.862],
];
