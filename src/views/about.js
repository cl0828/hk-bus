import { APP_VERSION_LABEL, PROJECTED_FARE_NOTE } from "../constants.js";
import { store } from "../store.js";
import { esc, fmtHktStamp } from "../utils.js";

export function footerHtml() {
  const built = store.DATA?.builtAt ? fmtHktStamp(store.DATA.builtAt) : "";
  return `<footer>資料最後更新：${esc(built)}（香港時間 · ${esc(store.dataSourceNote)}）<br>${esc(APP_VERSION_LABEL)} · <button type="button" id="dataupdatebtn" aria-label="更新巴士資料">更新資料</button><span id="dataupdatestatus" role="status"></span></footer>`;
}

export function renderAbout($app) {
  const sections = [
    ["點用", [
      "搜尋：打路線編號、站名或地點；點路線睇沿途車站同下 2–3 班車，點車站睇嗰站所有路線。📍 附近、📷 影相喺搜尋框旁邊。",
      "我的常用：撳左上角 ☆ 加入（最多 5 個），撳 ★ 移除會先確認；常用喺搜尋結果排最前，標明「★常用」。",
      "行程規劃：揀起點同目的地自動搜尋，比較最快／最平／最少轉乘；可揀出發／到達時間，剔兩個方案可並排比較（連落雨步行風險）。",
      "沿途天氣：規劃會顯示起點、目的地同已剔方案嘅轉車天文台地區雨量（剔兩個方案會顯示兩個轉車點）；落雨時優先直達／同站轉乘、少步行。",
      "落車提醒：揀路線同落車站後全屏顯示而家／下一站，接近時畫面閃爍警告（只畫面，冇聲），大掣隨時停止；設定會保存，重開撳「繼續提醒」。請保持 app 開住。",
      "車站頁「由呢度出發／去呢度」一撳填入行程規劃。",
    ]],
    ["車費", [
      "車費旁邊可揀成人／小童／長者，選擇會記住；小童半價，長者兩蚊兩折（不適用路線會標明，長者半價）。",
      PROJECTED_FARE_NOTE + "。",
    ]],
    ["要知嘅限制", [
      "涵蓋九巴、龍運、城巴、嶼巴；嶼巴冇即時到站時間。🚌 係按到站時間推算，唔係 GPS。",
      "冇乘客量同逐站有蓋資料；車站通告以運輸署為準，冇警告唔代表一定正常。",
      "落車提醒靠 GPS，隧道／室內可能唔準，請同時睇車上顯示；鎖屏／背景唔會追蹤。",
      "影相搵站喺電話運行，相片唔會離開部電話。",
      "v4.1：修正舊版瀏覽器部分更新快取未自動復原嘅問題 — 「更新資料」專注讀取 GitHub Actions 生成嘅同源 data.json，唔再喺瀏覽器直接下載會被九巴封鎖嘅大型站序檔，亦會自動以完整 data.json 覆寫舊嘅部分更新快取。",
      "v4.0：全面重構及效能優化 — 拆出 data.json 及 IndexedDB／離線 Service Worker 快取，大幅加快啟動及搜尋速度；預先建立路線索引及常用快取；由 GitHub Actions 定期更新城巴新路線及運輸署交通通告（notices.json）；修正淺色模式文字對比、地圖／定位記憶體洩漏、螢幕常亮釋放、香港時區計算，以及車站撳星唔再重載班次。",
      "v3.8：落車提醒標明只畫面冇聲；規劃時間標籤對數；尾班車只標真正尾班嗰班；★常用同公司標籤間距對齊；沿途天氣跟已剔方案顯示轉車天氣。",
    ]],
  ];
  $app.innerHTML = `
    <h2>說明</h2>
    <p class="dim small">九巴、龍運、城巴、嶼巴，一個地方睇晒路線、班次同行程。</p>
    <p class="small bold accent">${esc(APP_VERSION_LABEL)}</p>
    <div class="about">${sections.map(([title, points]) => `
      <h3>${esc(title)}</h3>
      <ul>${points.map((pt) => `<li>${esc(pt)}</li>`).join("")}</ul>`).join("")}
    </div>
    <p class="dim small" style="margin-top:20px">資料來源：運輸署及各巴士公司公開數據、香港天文台天氣；步行路線資料 © OpenStreetMap contributors。</p>
    ${footerHtml()}`;
}
