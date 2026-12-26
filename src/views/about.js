import { APP_VERSION_LABEL, FAV_MAX, PROJECTED_FARE_NOTE } from "../constants.js";
import { store } from "../store.js";
import { esc, fmtHktStamp } from "../utils.js";

export function footerHtml() {
  const built = store.DATA?.builtAt ? fmtHktStamp(store.DATA.builtAt) : "";
  return `<footer>資料最後更新：${esc(built)}（香港時間 · ${esc(store.dataSourceNote)}）<br>${esc(APP_VERSION_LABEL)} · <button type="button" id="dataupdatebtn" aria-label="更新巴士資料">更新資料</button><span id="dataupdatestatus" role="status"></span></footer>`;
}

export function renderAbout($app) {
  const sections = [
    ["點用", [
      "搜尋：打路線編號、電車站編號（如 76W）、站名或地點，或者撳 🔢 用巴士專用鍵盤單手輸入、撳「🚋 香港電車」一撳瀏覽 6 條電車線；點路線睇沿途車站同下 2–3 班車（可展開車程／車費預覽及實時地圖），點車站睇嗰站所有路線並可釘選「📌 只睇心水」。📍 附近、📷 影相喺搜尋框旁邊。",
      `我的常用：分設「返工／放工／其他」時段分類（每類最多 ${FAV_MAX} 個），按時間自動切換；撳 ☆ 加入、撳 ★ 移除會先確認；常用路線有交通通告或突發消息時會於首頁主動提醒。`,
      "行程規劃：支援「自動規劃」比較最快／最平／最少轉乘（剔兩個方案並排比較），以及「自訂轉車」自選 2 至 3 程候選路線（可 ★ 儲存組合及 ⇅ 一撳回程），即時計算接駁等待時間及八達通轉乘優惠。",
      "沿途天氣：規劃會顯示起點、目的地及轉車站天文台地區雨量；起點或目的地落雨、酷熱（≥33°C／酷熱天氣警告）或寒冷（≤12°C／寒冷天氣警告）時優先直達／同站轉乘、少步行。",
      "落車提醒：揀路線同落車站後全屏顯示而家／下一站，接近時畫面閃爍警告（只畫面，冇聲），大掣隨時停止；設定會保存，重開撳「繼續提醒」。請保持 app 開住。",
      "車站頁「由呢度出發／去呢度」一撳填入行程規劃。",
    ]],
    ["車費", [
      "車費旁邊可揀成人／小童／長者，選擇會記住；巴士小童半價、長者兩蚊兩折（不適用路線會標明，長者半價）；香港電車劃一收費（成人 $3.3、小童 $1.6、65歲或以上長者 $1.5；60–64歲樂悠咭 $2.0）。",
      PROJECTED_FARE_NOTE + "。",
    ]],
    ["要知嘅限制", [
      "涵蓋九巴、龍運、城巴、嶼巴、港鐵巴士及香港電車即時班次及路線資料；港鐵巴士 🚌 顯示實時 GPS 位置，其餘營辦商按到站時間推算；弱網時會暫用近期快取估算並於恢復網絡後自動更新。",
      "冇乘客量同逐站有蓋資料；車站通告以運輸署為準，冇警告唔代表一定正常。",
      "落車提醒靠 GPS，隧道／室內可能唔準，請同時睇車上顯示；鎖屏／背景唔會追蹤。",
      "影相搵站內置免費 Cloudflare AI 辨識（無需 API Key），只會將壓縮後並清除 EXIF 定位嘅站牌相片傳送至 AI 服務；離線或額滿會自動退回本機辨識（亦可選填自備 Mistral AI 或 OpenRouter 金鑰）。",
    ]],
  ];
  $app.innerHTML = `
    <h2>說明</h2>
    <p class="dim small">九巴、龍運、城巴、嶼巴、港鐵巴士及香港電車，一個地方睇晒路線、班次同行程。</p>
    <p class="small bold accent">${esc(APP_VERSION_LABEL)}</p>
    <div class="about">${sections.map(([title, points]) => `
      <h3>${esc(title)}</h3>
      <ul>${points.map((pt) => `<li>${esc(pt)}</li>`).join("")}</ul>`).join("")}
    </div>
    <p class="dim small" style="margin-top:20px">資料來源：運輸署、各巴士公司及香港電車公開數據、香港天文台天氣；步行路線資料 © OpenStreetMap contributors。</p>
    ${footerHtml()}`;
}
