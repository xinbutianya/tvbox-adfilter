// ============================================================
// TVBox「360资源」插播博彩广告 · 净化服务（Deno Deploy 云端版）
// 作用：把 m3u8 列表里的广告分片删掉，正片原样保留
// 部署：dash.deno.com → New Playground → 全选粘贴本文件 → Save & Deploy
// 电视端「配置地址」填： https://<你的项目名>.deno.dev/config.json
// ============================================================

const SRC_API = "https://360zy.com/api.php/provide/vod";
const SRC_CFG = "https://gh-proxy.com/https://raw.githubusercontent.com/xinbutianya/tvbox/main/config.json";
const AD_DOMAINS = ["360zyx.vip"]; // 广告分片所在域名（含其子域）
const UA = "Mozilla/5.0 (Linux; Android 4.4.2; VIDAA) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/30.0 Mobile Safari/537.36";

// 简单内存缓存，减少回源
const buf = new Map<string, [number, string]>();
const TTL = 120000;

async function getText(u: string): Promise<string> {
  const hit = buf.get(u);
  if (hit && Date.now() - hit[0] < TTL) return hit[1];
  const r = await fetch(u, { headers: { "user-agent": UA, referer: "https://360zy.com/" } });
  if (!r.ok) throw new Error("upstream " + r.status + " " + u);
  const body = await r.text();
  if (buf.size > 300) buf.clear();
  buf.set(u, [Date.now(), body]);
  return body;
}

function absOf(base: string, p: string): string {
  try { return new URL(p, base).href; } catch { return p; }
}

function isAd(url: string): boolean {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return AD_DOMAINS.some((a) => h === a || h.endsWith("." + a));
  } catch { return false; }
}

// 核心：清洗播放列表
function clean(text: string, page: string, self: string): string {
  if (!/^#EXTM3U/m.test(text)) return text; // 不是 m3u8 就原样透传

  const master = /#EXT-X-STREAM-INF|#EXT-X-MEDIA:/i.test(text);
  const hasAes = /#EXT-X-KEY:[^\n]*METHOD=AES-128/i.test(text);
  const L = text.split(/\r?\n/);
  const out: string[] = [];
  let i = 0;
  let dropped = 0;

  while (i < L.length) {
    const line = L[i];
    const t = line.trim();
    if (!t) { i++; continue; }

    // 广告块：从 #EXT-X-KEY:METHOD=NONE 起到下一个 #EXT-X-DISCONTINUITY 之前
    // （该结构带独立时间轴标记，整块删除不影响正片；边界 DISCONTINUITY 保留）
    if (/^#EXT-X-KEY:/i.test(t) && /METHOD=NONE/i.test(t) && hasAes) {
      let j = i + 1;
      while (j < L.length && !/^#EXT-X-DISCONTINUITY/i.test(L[j].trim())) j++;
      dropped += L.slice(i, j).filter((x) => x.trim() && !x.trim().startsWith("#")).length;
      // 广告块前后各有一个时间轴标记；若上一个已输出过，块尾这个就一并跳过，避免相邻重复
      if (j < L.length && out.length && /^#EXT-X-DISCONTINUITY/i.test(out[out.length - 1].trim())) j++;
      i = j;
      continue;
    }

    // 分片 / 变体地址
    if (!t.startsWith("#")) {
      const url = absOf(page, t);
      if (isAd(url)) {
        if (out.length && /^#EXTINF/i.test(out[out.length - 1])) out.pop();
        dropped++;
        i++;
        continue;
      }
      // master 里的子列表必须继续走本服务，否则会绕过净化
      out.push(master ? self + "/m3u8?u=" + encodeURIComponent(url) : url);
      i++;
      continue;
    }

    // 注释行里的 URI="..."（密钥、EXT-X-MAP）转绝对地址
    const mu = line.match(/URI="([^"]+)"/);
    if (mu) { out.push(line.replace(mu[1], absOf(page, mu[1]))); i++; continue; }

    out.push(line);
    i++;
  }

  const kept = out.filter((x) => x && !x.startsWith("#")).length;
  console.log("[clean] " + page + " 删 " + dropped + " 片 / 留 " + kept + " 片");
  return out.join("\n") + "\n";
}

Deno.serve(async (req: Request) => {
  const u = new URL(req.url);
  const self = u.origin;

  try {
    if (u.pathname === "/" || u.pathname === "/health") {
      return new Response("TVBox 360 filter OK", { headers: { "content-type": "text/plain; charset=utf-8" } });
    }

    // 配置：只把 360 的接口指向本服务，其余站点不动
    if (u.pathname === "/config.json") {
      const cfg = JSON.parse(await getText(SRC_CFG));
      for (const s of cfg.sites ?? []) {
        if (typeof s.api === "string" && s.api.includes("360zy")) s.api = self + "/api360";
      }
      return new Response(JSON.stringify(cfg), { headers: { "content-type": "application/json; charset=utf-8" } });
    }

    // 360 接口：把每集的 m3u8 地址改写成本服务地址
    if (u.pathname === "/api360") {
      const q = u.searchParams.toString();
      const j = JSON.parse(await getText(SRC_API + "?" + q));
      for (const v of j.list ?? []) {
        if (!v.vod_play_url) continue;
        v.vod_play_url = String(v.vod_play_url).split("#").map((seg: string) => {
          const k = seg.lastIndexOf("$");
          if (k < 0) return seg;
          const name = seg.slice(0, k);
          const link = seg.slice(k + 1);
          if (!/^https?:\/\//.test(link)) return seg;
          return name + "$" + self + "/m3u8?u=" + encodeURIComponent(link);
        }).join("#");
      }
      return new Response(JSON.stringify(j), { headers: { "content-type": "application/json; charset=utf-8" } });
    }

    // 播放列表净化
    if (u.pathname === "/m3u8") {
      const target = u.searchParams.get("u");
      if (!target) return new Response("missing u", { status: 400 });
      const body = clean(await getText(target), target, self);
      return new Response(body, { headers: { "content-type": "application/vnd.apple.mpegurl; charset=utf-8" } });
    }

    return new Response("not found", { status: 404 });
  } catch (e) {
    return new Response("ERR " + String(e), { status: 502 });
  }
});
