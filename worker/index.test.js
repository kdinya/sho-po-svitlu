import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import worker, {
  extractScheduleDates,
  handleRequest,
  normalizeChannel,
  parseIntervals,
  parseQueues,
  parseTelegramHtml,
  mergeTelegramScheduleData,
  isScheduleCancellation,
  extractEffectiveMinutes,
  preserveElapsedOutages,
  normalizeYasno,
  normalizeMykolaiv,
  normalizeLviv,
  parseCherkasyContent,
  parseSumyOcr,
  readSumySchedulePosts,
  readLimitedResponseBytes,
  callOcrSpace,
  getOcrSpaceKeys,
  getTelegramBotToken,
  recountUsers,
  normalizeSetupNickname,
  CompletedSetupCounter,
} from "./index.js";

const NOW = new Date("2026-11-08T18:00:00.000Z");

function messageBlock(text, postedAt, id) {
  return `<div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message" data-post="test/${id}"><div class="tgme_widget_message_text js-message_text" dir="auto">${text.replaceAll("\n", "<br>")}</div><a class="tgme_widget_message_date"><time datetime="${postedAt}"></time></a></div></div>`;
}

test("нормалізує лише публічне ім'я Telegram-каналу, а не довільний URL", () => {
  assert.deepEqual(normalizeChannel("https://t.me/s/SvitloMalovyskivskohoRaionu"), {
    username: "SvitloMalovyskivskohoRaionu",
    url: "https://t.me/s/SvitloMalovyskivskohoRaionu",
  });
  assert.equal(normalizeChannel("@my_channel").url, "https://t.me/s/my_channel");
  assert.equal(normalizeChannel("https://app.yasno.ua/api/blackout-service/public/shutdowns/regions/3/dsos/301/planned-outages").sourceId, "source-dnipro-dtem");
  assert.equal(normalizeChannel("https://www.cherkasyoblenergo.com/api/v1/posts/main?lang=uk&limit=10").sourceId, "source-cherkasy");
  assert.equal(normalizeChannel("https://t.me/s/SumyEnergo").sourceId, "source-sumy");
  assert.throws(() => normalizeChannel("https://example.com/secret"), /публічний канал/);
  assert.throws(() => normalizeChannel("../../internal"), /публічний канал/);
});


function fullYasnoFixture(status = "ScheduleApplies") {
  return Object.fromEntries(Array.from({ length: 12 }, (_, index) => {
    const queue = `${Math.floor(index / 2) + 1}.${index % 2 + 1}`;
    return [queue, {
      today: { date: "2026-11-10T00:00:00+02:00", status, slots: [{ start: 0, end: 120, type: "NotPlanned" }, { start: 120, end: 180, type: "Definite" }, { start: 180, end: 1440, type: "NotPlanned" }] },
      tomorrow: { date: "2026-11-11T00:00:00+02:00", status: "WaitingForSchedule", slots: [] },
      updatedOn: "2026-11-10T04:00:00Z",
    }];
  }));
}

test("YASNO: normalizes only complete, valid 12-queue schedules", () => {
  const result = normalizeYasno(fullYasnoFixture(), "source-dnipro-dtem", new Date("2026-11-10T04:00:00Z"));
  assert.equal(Object.keys(result.schedules).length, 1, "WaitingForSchedule for tomorrow is not presented as a schedule");
  assert.deepEqual(result.schedules["2026-11-10"].queues["1.1"], [{ start: 120, end: 180 }]);
  const missing = fullYasnoFixture(); delete missing["6.2"];
  assert.throws(() => normalizeYasno(missing, "source-dnipro-dtem"), /відсутні черги/);
  const broken = fullYasnoFixture(); broken["1.1"].today.slots[0].end = 119;
  assert.deepEqual(normalizeYasno(broken, "source-dnipro-dtem", new Date("2026-11-10T04:00:00Z")).schedules, {});
  const unknown = fullYasnoFixture(); unknown["1.1"].today.slots[0].type = "Probable";
  assert.deepEqual(normalizeYasno(unknown, "source-dnipro-dtem", new Date("2026-11-10T04:00:00Z")).schedules, {});
});

test("Cherkasy: parses all 12 official queue rows and rejects a missing row", () => {
  const rows = Array.from({ length: 12 }, (_, index) => `<p>${Math.floor(index / 2) + 1}.${index % 2 + 1}&nbsp;<span>00</span><span>:00 - 02:00,&nbsp;</span><span>04</span><span>:00 - 06:00</span></p>`).join("");
  const queues = parseCherkasyContent(rows);
  assert.equal(Object.keys(queues).length, 12);
  assert.deepEqual(queues["1.1"], [{ start: 0, end: 120 }, { start: 240, end: 360 }]);
  assert.equal(parseCherkasyContent(rows.replace(/<p>6\.2[\s\S]*?<\/p>/, "")), null);
});

test("Sumy OCR keeps the last outage interval when it ends at midnight", () => {
  const text = Array.from({ length: 12 }, (_, index) => `${Math.floor(index / 2) + 1}.${index % 2 + 1} | 00:00 - 02:00 | 22:00 - 00:00`).join("\n");
  const queues = parseSumyOcr(text);
  assert.equal(Object.keys(queues).length, 12);
  assert.deepEqual(queues["1.1"], [{ start: 0, end: 120 }, { start: 1320, end: 1440 }]);
});

test("Sumy OCR fails closed unless all 12 subqueues have readable time ranges", () => {
  const text = Array.from({ length: 12 }, (_, index) => `${Math.floor(index / 2) + 1}.${index % 2 + 1} | 00:00 - 02:00 | 04:00 - 06:00`).join("\n");
  assert.equal(Object.keys(parseSumyOcr(text)).length, 12);
  assert.equal(parseSumyOcr(text.split("\n").slice(0, 11).join("\n")), null);
  assert.equal(parseSumyOcr(text.replace("1.1", "9.9")), null);
  assert.equal(parseSumyOcr(text.replace("00:00 - 02:00 | 04:00 - 06:00", "00:00 - 05:00 | 04:00 - 06:00")), null, "overlapping intervals are rejected");
});

test("OCR keys are discovered by numbered Cloudflare Secret name, deduplicated, and support the legacy first name", () => {
  assert.deepEqual(getOcrSpaceKeys({ OCR_SPACE_API_KEY_1: "one", OCR_SPACE_API_KEY_2: "two", OCR_SPACE_API_KEY_4: "four" }), ["one", "two", "four"]);
  assert.deepEqual(getOcrSpaceKeys({ OCR_SPACE_API_KEY: "legacy", OCR_SPACE_API_KEY_2: "two" }), ["legacy", "two"]);
  assert.deepEqual(getOcrSpaceKeys({ OCR_SPACE_API_KEY_1: " same ", OCR_SPACE_API_KEY_2: "same", OCR_SPACE_API_KEY_3: "three" }), ["same", "three"]);
  const fifty = Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`OCR_SPACE_API_KEY_${index + 1}`, `key-${index + 1}`]));
  assert.equal(getOcrSpaceKeys(fifty).length, 50);
});

test("Sumy Telegram parser binds an image to its post and explicit date", () => {
  const html = `<div class="tgme_widget_message_wrap"><div class="tgme_widget_message" data-post="SumyEnergo/3882"><a class="tgme_widget_message_photo_wrap" href="https://t.me/SumyEnergo/3882" style="background-image:url('https://cdn4.telesco.pe/file/schedule.jpg')"></a><div class="tgme_widget_message_text">Завтра, 10-11-2026, діятимуть графіки погодинних відключень</div><time datetime="2026-11-09T18:04:52+00:00"></time></div></div>`;
  const posts = readSumySchedulePosts(html, "2026-11-10");
  assert.equal(posts.length, 1);
  assert.equal(posts[0].postId, "3882");
  assert.equal(posts[0].date, "2026-11-10");
  assert.equal(posts[0].photoUrl, "https://cdn4.telesco.pe/file/schedule.jpg");
});

test("Sumy Telegram parser розпізнає оновлення 'зміни в обсяг застосування графіків погодинних відключень' та ГПВ", () => {
  const html = `
    <div class="tgme_widget_message_wrap"><div class="tgme_widget_message" data-post="SumyEnergo/3940"><a class="tgme_widget_message_photo_wrap" style="background-image:url('https://cdn4.telesco.pe/file/photo1.jpg')"></a><div class="tgme_widget_message_text">Завтра, 19-11-2026, діятимуть графіки погодинних відключень</div><time datetime="2026-11-18T18:44:27+00:00"></time></div></div>
    <div class="tgme_widget_message_wrap"><div class="tgme_widget_message" data-post="SumyEnergo/3943"><a class="tgme_widget_message_photo_wrap" style="background-image:url('https://cdn4.telesco.pe/file/photo2.jpg')"></a><div class="tgme_widget_message_text">Шановні споживачі електроенергії! Командою НЕК "Укренерго" внесено зміни в обсяг застосування графіків погодинних відключень на 19-11-2026.</div><time datetime="2026-11-18T20:59:17+00:00"></time></div></div>
    <div class="tgme_widget_message_wrap"><div class="tgme_widget_message" data-post="SumyEnergo/3944"><a class="tgme_widget_message_photo_wrap" style="background-image:url('https://cdn4.telesco.pe/file/photo3.jpg')"></a><div class="tgme_widget_message_text">Шановні споживачі! Командою НЕК "Укренерго" внесено зміни в обсяг застосування графіків погодинних відключень на 19-11-2026.</div><time datetime="2026-11-19T04:07:38+00:00"></time></div></div>
    <div class="tgme_widget_message_wrap"><div class="tgme_widget_message" data-post="SumyEnergo/3945"><a class="tgme_widget_message_photo_wrap" style="background-image:url('https://cdn4.telesco.pe/file/photo4.jpg')"></a><div class="tgme_widget_message_text">Увага! Введені графіки аварійних відключень для 1-10 черг.</div><time datetime="2026-11-19T05:00:00+00:00"></time></div></div>
  `;
  const posts = readSumySchedulePosts(html, "2026-11-19");
  assert.equal(posts.length, 3, "має знайти всі 3 погодинні графіки й проігнорувати аварійні відключення");
  assert.equal(posts[0].postId, "3944", "найновіший допис за 06:07 повинен бути першим");
  assert.equal(posts[1].postId, "3943");
  assert.equal(posts[2].postId, "3940");
  assert.equal(posts[0].photoUrl, "https://cdn4.telesco.pe/file/photo3.jpg");
});

test("Sumy Telegram parser розпізнає дату без року та скорочення ГПВ", () => {
  const html = `
    <div class="tgme_widget_message_wrap"><div class="tgme_widget_message" data-post="SumyEnergo/3950"><a class="tgme_widget_message_photo_wrap" style="background-image:url('https://cdn4.telesco.pe/file/gpv.jpg')"></a><div class="tgme_widget_message_text">Оновлені графіки погодинних відключень на 19.11</div><time datetime="2026-11-19T08:00:00+00:00"></time></div></div>
    <div class="tgme_widget_message_wrap"><div class="tgme_widget_message" data-post="SumyEnergo/3951"><a class="tgme_widget_message_photo_wrap" style="background-image:url('https://cdn4.telesco.pe/file/gpv2.jpg')"></a><div class="tgme_widget_message_text">Зміни до ГПВ на 20 листопада</div><time datetime="2026-11-19T09:00:00+00:00"></time></div></div>
  `;
  const postsToday = readSumySchedulePosts(html, "2026-11-19");
  assert.equal(postsToday.length, 2);
  assert.equal(postsToday.find(p => p.postId === "3950")?.date, "2026-11-19");
  assert.equal(postsToday.find(p => p.postId === "3951")?.date, "2026-11-20");
});

test("розбирає інтервали з двокрапками, хвилинами та переходом через північ", () => {
  assert.deepEqual(parseIntervals("00-02, 04:15–06:00, 12-12:30, 22-24, 22:00-00:00, 24:00-24:00, 25-26"), [
    { start: 0, end: 120 },
    { start: 255, end: 360 },
    { start: 720, end: 750 },
    { start: 1320, end: 1440 },
  ]);
});

test("витягує всі черги зі зразка та не плутає десятковий номер черги з часом", () => {
  const queues = parseQueues(`09.11.2026 за розпорядженням Укренерго:\nЧерга 1.1: 02-04, 06-08, 10-12\nЧерга 6.2: 00-02, 04-06, 12-12:30, 22-24`);
  assert.deepEqual(Object.keys(queues), ["1.1", "6.2"]);
  assert.deepEqual(queues["6.2"], [{ start: 0, end: 120 }, { start: 240, end: 360 }, { start: 720, end: 750 }, { start: 1320, end: 1440 }]);
  assert.deepEqual(parseQueues("Черга 1.1: відключень не буде"), { "1.1": [] });
  assert.deepEqual(parseQueues("Черга 1.2: світло є, відключення скасовано"), { "1.2": [] });
});

test("розпізнає українську дату й ISO дату тільки на сьогодні або завтра", () => {
  assert.deepEqual(extractScheduleDates("Сьогодні 08.11.2026. На завтра — 2026-11-09." , "2026-11-08"), ["2026-11-08", "2026-11-09"]);
  assert.deepEqual(extractScheduleDates("09.11 графік погодинних відключень", "2026-11-08"), ["2026-11-09"]);
  assert.deepEqual(extractScheduleDates("31.02.2026", "2026-11-08"), []);
});

test("з Telegram preview бере найновіший допис для завтра й окремо зберігає сьогоднішній", () => {
  const html = `<html><head><meta property="og:title" content="Світло громади"></head><body>${[
    messageBlock("08.11.2026 графік\nЧерга 6.2: 00-02, 06-08", "2026-11-08T06:00:00+00:00", 1),
    messageBlock("09.11.2026 графік\nЧерга 6.2: 02-04, 12-12:30", "2026-11-08T10:00:00+00:00", 2),
    messageBlock("09.11.2026 ОНОВЛЕНО\nЧерга 6.2: 04-06, 14-16, 20-22", "2026-11-08T14:00:00+00:00", 3),
  ].join("")}</body></html>`;
  const result = parseTelegramHtml(html, { channel: "example_channel", now: NOW });
  assert.equal(result.title, "Світло громади");
  assert.equal(result.analyzedMessages, 3);
  assert.deepEqual(result.schedules["2026-11-08"].queues["6.2"], [{ start: 0, end: 120 }, { start: 360, end: 480 }]);
  assert.deepEqual(result.schedules["2026-11-09"].queues["6.2"], [{ start: 240, end: 360 }, { start: 840, end: 960 }, { start: 1200, end: 1320 }]);
  assert.equal(result.schedules["2026-11-09"].postedAt, "2026-11-08T14:00:00.000Z");
});

test("Worker додає CORS і повідомляє про невалідне посилання без мережевого запиту", async () => {
  const response = await handleRequest(new Request("https://worker.example/api/schedule?channel=https%3A%2F%2Fexample.com%2Fprivate", { headers: { Origin: "https://app.example" } }), {});
  assert.equal(response.status, 400);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
  assert.match((await response.json()).message, /публічний канал/);
});

test("запит каналу надсилає коректно нормалізоване повідомлення й не довіряє HTML у полях", async () => {
  const originalFetch = globalThis.fetch;
  let telegramPayload;
  globalThis.fetch = async (_url, options) => {
    telegramPayload = JSON.parse(options.body);
    return Response.json({ ok: true, result: { message_id: 1 } });
  };
  try {
    const response = await handleRequest(new Request("https://worker.example/api/request-channel", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ region: "Кіровоградська область", channelUrl: "@sho_po_svitlu", senderName: "<b>Олена</b>", requestType: "new", note: "<script>bad</script>" }),
    }), { TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_CHANNEL_ID: "@sho_po_svitlu" });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).sentToTelegram, true);
    assert.equal(telegramPayload.chat_id, "@sho_po_svitlu");
    assert.match(telegramPayload.text, /https:\/\/t\.me\/s\/sho_po_svitlu/);
    assert.match(telegramPayload.text, /&lt;b&gt;Олена&lt;\/b&gt;/);
    assert.doesNotMatch(telegramPayload.text, /<script>/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("запит каналу відхиляє невалідні дані й повертає помилку без налаштованого бота", async () => {
  const invalid = await handleRequest(new Request("https://worker.example/api/request-channel", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ region: "Не область", channelUrl: "https://example.com" }),
  }), { TELEGRAM_BOT_TOKEN: "test-token" });
  assert.equal(invalid.status, 400);

  const unconfigured = await handleRequest(new Request("https://worker.example/api/request-channel", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ region: "Кіровоградська область", channelUrl: "https://t.me/sho_po_svitlu" }),
  }), {});
  assert.equal(unconfigured.status, 503);
  assert.equal((await unconfigured.json()).error, "not_configured");
});

test("запит каналу не повертає успіх, якщо Telegram не підтвердив доставку", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ ok: false, description: "Forbidden" }, { status: 403 });
  try {
    const response = await handleRequest(new Request("https://worker.example/api/request-channel", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ region: "Кіровоградська область", channelUrl: "https://t.me/sho_po_svitlu" }),
    }), { TELEGRAM_BOT_TOKEN: "test-token" });
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error, "telegram_delivery_failed");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Worker health endpoint повертає JSON і OPTIONS відповідає на CORS preflight", async () => {
  const health = await handleRequest(new Request("https://worker.example/api/health"), {});
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);
  const options = await handleRequest(new Request("https://worker.example/api/schedule", { method: "OPTIONS" }), {});
  assert.equal(options.status, 204);
  assert.equal(options.headers.get("Access-Control-Allow-Methods"), "GET, OPTIONS");
});

test("Worker використовує KV namespace через binding KV_BINDING", async () => {
  const entries = new Map();
  const kv = {
    async get(key) {
      const value = entries.get(key);
      if (value == null) return null;
      try { return JSON.parse(value); } catch { return value; }
    },
    async put(key, value) { entries.set(key, value); },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(`<html><head><meta property="og:title" content="Тест"></head><body>${messageBlock("08.11.2026 графік\nЧерга 1.1: 02-04", "2026-11-08T12:00:00Z", 1)}</body></html>`);
  try {
    const response = await handleRequest(new Request("https://worker.example/api/schedule?channel=example_channel"), { KV_BINDING: kv });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).channel, "example_channel");
    assert.equal(entries.size, 2);
    assert.ok([...entries.keys()].some((key) => /^channel:/.test(key)));
    assert.ok([...entries.keys()].some((key) => /^queues:/.test(key)));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("після часткового виправлення скасовує не згадані черги (відключень не буде) та оновлює згадані", async () => {
  const kv = memoryKv();
  const originalFetch = globalThis.fetch;
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const get = (type) => parts.find((part) => part.type === type)?.value;
  const tomorrow = new Date(Date.UTC(Number(get("year")), Number(get("month")) - 1, Number(get("day")) + 1));
  const tomorrowDate = `${String(tomorrow.getUTCDate()).padStart(2, "0")}.${String(tomorrow.getUTCMonth() + 1).padStart(2, "0")}.${tomorrow.getUTCFullYear()}`;
  const makeQueues = (count, corrected) => Array.from({ length: count }, (_, index) => {
    const queue = `${Math.floor(index / 2) + 1}.${index % 2 + 1}`;
    const start = corrected && index < 4 ? 12 + index * 2 : 2 + index * 2;
    return `Черга ${queue}: ${String(start).padStart(2, "0")}-${String(start + 1).padStart(2, "0")}`;
  }).join("\n");
  let stage = 0;
  globalThis.fetch = async () => {
    const dateText = tomorrowDate;
    const count = stage === 0 ? 6 : stage === 1 ? 4 : 8;
    return new Response(`<html><head><meta property="og:title" content="Тест"></head><body>${messageBlock(`${dateText} графік\n${makeQueues(count, stage === 1)}`, now.toISOString(), stage + 1)}</body></html>`);
  };
  try {
    const url = "https://worker.example/api/schedule?channel=example_channel";
    const firstResponse = await handleRequest(new Request(url), { KV_BINDING: kv });
    const first = await firstResponse.json();
    const scheduleDate = Object.keys(first.schedules)[0];
    assert.equal(scheduleDate, first.tomorrow);
    assert.equal(Object.keys(first.schedules[scheduleDate].queues).length, 12);
    assert.deepEqual(first.schedules[scheduleDate].queues["3.1"], [{ start: 600, end: 660 }]);
    assert.deepEqual(first.schedules[scheduleDate].queues["4.1"], []);

    stage = 1;
    ageSourceCaches(kv, 240);
    const correctionResponse = await handleRequest(new Request(`${url}&refresh=1`), { KV_BINDING: kv });
    const result = await correctionResponse.json();
    assert.equal(Object.keys(result.schedules[scheduleDate].queues).length, 12);
    assert.deepEqual(result.schedules[scheduleDate].queues["1.1"], [{ start: 720, end: 780 }]);
    // Черги 3.1 немає в оновленому повідомленні (stage 1 містить лише 4 черги: 1.1-2.2), тому відключення скасовуються
    assert.deepEqual(result.schedules[scheduleDate].queues["3.1"], []);
    assert.equal(result.knownQueues.length, 12);

    stage = 2;
    ageSourceCaches(kv, 240);
    const tomorrowResponse = await handleRequest(new Request(`${url}&refresh=1`), { KV_BINDING: kv });
    const tomorrowResult = await tomorrowResponse.json();
    assert.equal(Object.keys(tomorrowResult.schedules[tomorrowResult.tomorrow].queues).length, 12);
    assert.equal(tomorrowResult.knownQueues.length, 12);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("після оновлення не підміняє вже минулі періоди новими плановими інтервалами", () => {
  const date = "2026-11-11";
  const merged = mergeTelegramScheduleData({
    today: date, tomorrow: "2026-11-12", fetchedAt: "2026-11-11T12:50:00.000Z",
    schedules: { [date]: { date, queues: { "1.1": [{ start: 480, end: 600 }, { start: 900, end: 1020 }] } } },
  }, {
    schedules: { [date]: { date, queues: { "1.1": [{ start: 480, end: 540 }] } } },
  });
  assert.deepEqual(merged.schedules[date].queues["1.1"], [
    { start: 480, end: 540 },
    { start: 900, end: 1020 },
  ]);
});

test("після корекції зберігає минуле відключення й завершує активне часом оновлення", () => {
  const date = "2026-11-11";
  const now = new Date("2026-11-11T12:50:00.000Z"); // 14:50 in Kyiv
  const merged = mergeTelegramScheduleData({
    channel: "example_channel", today: date, tomorrow: "2026-11-12", fetchedAt: now.toISOString(),
    schedules: { [date]: { date, postedAt: "2026-11-11T12:50:00.000Z", queues: { "1.1": [] } } }, knownQueues: ["1.1"],
  }, {
    schedules: { [date]: { date, queues: { "1.1": [{ start: 480, end: 540 }, { start: 840, end: 960 }] } } },
    knownQueues: ["1.1"],
  });
  assert.deepEqual(merged.schedules[date].queues["1.1"], [
    { start: 480, end: 540 },
    { start: 840, end: 890 },
  ]);
});

test("Worker повертає 405 для не-GET запитів", async () => {
  const post = await handleRequest(new Request("https://worker.example/api/schedule", { method: "POST" }), {});
  assert.equal(post.status, 405);
  const data = await post.json();
  assert.equal(data.error, "method_not_allowed");
});

test("Worker повертає 404 для невідомих маршрутів", async () => {
  const notFound = await handleRequest(new Request("https://worker.example/api/unknown-endpoint"), {});
  assert.equal(notFound.status, 404);
  const data = await notFound.json();
  assert.equal(data.error, "not_found");
});

test("Worker повертає 502, якщо Telegram повертає помилку сервера", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("Internal Server Error", { status: 500 });
  try {
    const response = await handleRequest(new Request("https://worker.example/api/schedule?channel=test_channel"), {});
    assert.equal(response.status, 502);
    const data = await response.json();
    assert.equal(data.error, "channel_unavailable");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("розбирає черги з різними видами тире, двокрапками та пробілами", () => {
  const text = `Черга 1.1 - 00:00 - 02:00, 06:00 – 08:00\nчерги 2.2: 10:00 — 12:00, 18:00 − 20:00`;
  const queues = parseQueues(text);
  assert.deepEqual(Object.keys(queues), ["1.1", "2.2"]);
  assert.deepEqual(queues["1.1"], [{ start: 0, end: 120 }, { start: 360, end: 480 }]);
  assert.deepEqual(queues["2.2"], [{ start: 600, end: 720 }, { start: 1080, end: 1200 }]);
});

test("ігнорує повідомлення без графіків відключень", () => {
  const plainText = "Увага! Завтра плануються аварійно-відновлювальні роботи на підстанції. Слідкуйте за оновленнями.";
  assert.deepEqual(parseQueues(plainText), {});
});

test("getTelegramBotToken: коректно розпізнає та нормалізує токен бота з різних ключів env", () => {
  assert.equal(getTelegramBotToken({ TELEGRAM_BOT_TOKEN: "123456:ABC" }), "123456:ABC");
  assert.equal(getTelegramBotToken({ BOT_TOKEN: ' "bot987654:XYZ" ' }), "987654:XYZ");
  assert.equal(getTelegramBotToken({ my_telegram_token: "555:DEF" }), "555:DEF");
  assert.equal(getTelegramBotToken({}), null);
});

function memoryKv() {
  const entries = new Map();
  return {
    entries,
    async get(key, type) {
      const value = entries.get(key) ?? null;
      if (value == null || type !== "json") return value;
      try { return JSON.parse(value); } catch { return null; }
    },
    async put(key, value) { entries.set(key, value); },
    async delete(key) { entries.delete(key); },
    async list({ prefix = "", cursor } = {}) {
      const keys = [...entries.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name }));
      const start = Number(cursor ?? 0);
      const page = keys.slice(start, start + 2);
      const done = start + 2 >= keys.length;
      return { keys: page, list_complete: done, cursor: done ? undefined : String(start + 2) };
    },
  };
}

function memoryCompletedCounter() {
  const entries = new Map();
  let queue = Promise.resolve();
  const storage = {
    async get(key) { return entries.get(key); },
    async put(key, value) { entries.set(key, value); },
    async delete(key) { return entries.delete(key); },
    async list(options = {}) {
      const prefix = options.prefix || "";
      return new Map([...entries].filter(([key]) => key.startsWith(prefix)).slice(0, options.limit || Infinity));
    },
    async transaction(callback) {
      let release;
      const previous = queue;
      queue = new Promise((resolve) => { release = resolve; });
      await previous;
      try { return await callback(storage); } finally { release(); }
    },
  };
  const instance = new CompletedSetupCounter({ storage });
  return {
    entries,
    idFromName(name) { return name; },
    get(_id) { return { fetch: (request) => instance.fetch(request) }; },
  };
}


test("OCR lock serializes same-image work and rotates the selected key", async () => {
  const counter = memoryCompletedCounter();
  const digest = "a".repeat(64);
  const claim = (imageDigest, keyCount) => counter.get("test").fetch(new Request("https://do/ocr/claim", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ digest: imageDigest, keyCount }),
  }));
  const release = (imageDigest) => counter.get("test").fetch(new Request("https://do/ocr/release", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ digest: imageDigest }),
  }));
  const first = await (await claim(digest, 50)).json();
  const blocked = await (await claim(digest, 50)).json();
  assert.deepEqual(first, { claimed: true, keyIndex: 0 });
  assert.deepEqual(blocked, { claimed: false });
  await release(digest);
  const next = await (await claim("b".repeat(64), 50)).json();
  assert.deepEqual(next, { claimed: true, keyIndex: 1 });
  await release("b".repeat(64));
  for (let index = 2; index < 50; index += 1) {
    const currentDigest = index.toString(16).padStart(64, "0");
    const rotated = await (await claim(currentDigest, 50)).json();
    assert.deepEqual(rotated, { claimed: true, keyIndex: index });
    await release(currentDigest);
  }
  const wrapped = await (await claim("c".repeat(64), 50)).json();
  assert.deepEqual(wrapped, { claimed: true, keyIndex: 0 }, "rotation index wraps at the configured key count");
  const tooMany = await claim("d".repeat(64), 51);
  assert.equal(tooMany.status, 400);
});

function ageSourceCaches(kv, seconds) {
  for (const [key, value] of kv.entries) {
    if (!/^(?:channel|official):/.test(key)) continue;
    const data = JSON.parse(value);
    data.fetchedAt = new Date(Date.parse(data.fetchedAt) - seconds * 1000).toISOString();
    kv.entries.set(key, JSON.stringify(data));
  }
}

function ping(id) {
  return new Request("https://worker.example/api/ping", { method: "POST", body: JSON.stringify({ id }) });
}

test("/api/ping: рахує унікальні пристрої й не дублює повторні візити", async () => {
  const kv = memoryKv();
  const env = { KV_BINDING: kv };
  const first = await (await handleRequest(ping("aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb"), env)).json();
  assert.deepEqual({ ok: first.ok, users: first.users, isNew: first.isNew }, { ok: true, users: 1, isNew: true });
  const repeat = await (await handleRequest(ping("aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb"), env)).json();
  assert.deepEqual({ users: repeat.users, isNew: repeat.isNew }, { users: 1, isNew: false });
  const second = await (await handleRequest(ping("cccccccc-1111-4222-8333-dddddddddddd"), env)).json();
  assert.equal(second.users, 2);
  const stats = await handleRequest(new Request("https://worker.example/api/stats"), env);
  assert.equal(stats.status, 200);
  assert.deepEqual(await stats.json(), { ok: true, users: 2 });
});

test("/api/complete-setup: починає новий лічильник з нуля, зберігаючи старі записи", async () => {
  const counter = memoryCompletedCounter();
  counter.entries.set("count", 26);
  counter.entries.set("user:previous-browser-id", "2026-11-08T00:00:00.000Z");
  const env = { COMPLETED_SETUP_COUNTER: counter };
  const before = await (await handleRequest(new Request("https://worker.example/api/completed-settings"), env)).json();
  assert.deepEqual(before, { ok: true, users: 0 });

  const id = "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb";
  const request = new Request("https://worker.example/api/complete-setup", {
    method: "POST", body: JSON.stringify({ id, nickname: "Олена" }),
  });
  const first = await (await handleRequest(request, env)).json();
  assert.deepEqual({ users: first.users, isNew: first.isNew }, { users: 1, isNew: true });
  assert.equal(counter.entries.get("count"), 26, "старий лічильник лишається недоторканим");
  assert.equal(counter.entries.has("user:previous-browser-id"), true, "старі записи лишаються збереженими");
  assert.equal(counter.entries.get("v2:count"), 1);
  assert.equal(counter.entries.has(`v2:user:${id}`), true);
});

test("/api/complete-setup: рахує тільки завершення з ніком і дедуплікує за ID", async () => {
  const env = { COMPLETED_SETUP_COUNTER: memoryCompletedCounter() };
  const id = "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb";
  const request = (nickname, clientId = id) => new Request("https://worker.example/api/complete-setup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: clientId, nickname }),
  });
  const first = await (await handleRequest(request("Олена"), env)).json();
  assert.deepEqual({ users: first.users, isNew: first.isNew, excluded: first.excluded }, { users: 1, isNew: true, excluded: false });
  const repeat = await (await handleRequest(request("Інший нік"), env)).json();
  assert.deepEqual({ users: repeat.users, isNew: repeat.isNew }, { users: 1, isNew: false });
  const second = await (await handleRequest(request("Тест", "cccccccc-1111-4222-8333-dddddddddddd"), env)).json();
  assert.equal(second.users, 2);
  assert.deepEqual(await (await handleRequest(new Request("https://worker.example/api/completed-settings"), env)).json(), { ok: true, users: 2 });
  assert.equal(env.COMPLETED_SETUP_COUNTER.entries.has(`v2:user:${id}`), true);
});

test("/api/complete-setup: виключає службовий нік без урахування регістру та прибирає попередній запис цього ID", async () => {
  const env = { COMPLETED_SETUP_COUNTER: memoryCompletedCounter() };
  const id = "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb";
  const request = (nickname) => new Request("https://worker.example/api/complete-setup", {
    method: "POST", body: JSON.stringify({ id, nickname }),
  });
  await handleRequest(request("Олена"), env);
  const excluded = await (await handleRequest(request("  SHOPOSVITLU_BOT  "), env)).json();
  assert.deepEqual({ users: excluded.users, isNew: excluded.isNew, excluded: excluded.excluded }, { users: 0, isNew: false, excluded: true });
  assert.equal(env.COMPLETED_SETUP_COUNTER.entries.has(`v2:user:${id}`), false);
  assert.equal(env.COMPLETED_SETUP_COUNTER.entries.get("v2:count"), 0);
  const laterCounted = await (await handleRequest(request("Олена"), env)).json();
  assert.equal(laterCounted.users, 1);
});

test("/api/completed-settings/nicknames: exposes nicknames only, migrates old records, and reports missing nicknames", async () => {
  const counter = memoryCompletedCounter();
  counter.entries.set("v2:count", 2);
  const oldId = "old-browser-id-1234567890";
  counter.entries.set(`v2:user:${oldId}`, "2026-11-10T00:00:00.000Z");
  counter.entries.set("v2:user:new-browser-id", { createdAt: "2026-11-11T00:00:00.000Z", nickname: "Світлячок" });
  const env = { COMPLETED_SETUP_COUNTER: counter };
  const response = await handleRequest(new Request("https://worker.example/api/completed-settings/nicknames"), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, users: 2, nicknames: ["Світлячок"], entries: [{ nickname: "Світлячок", lastSeen: null }], missingNicknames: 1 });

  const migrate = await handleRequest(new Request("https://worker.example/api/complete-setup", {
    method: "POST", body: JSON.stringify({ id: oldId, nickname: "Сонячний_Кіт" }),
  }), env);
  assert.equal((await migrate.json()).users, 2);
  const listed = await (await handleRequest(new Request("https://worker.example/api/completed-settings/nicknames"), env)).json();
  assert.equal(listed.missingNicknames, 0);
  assert.deepEqual(new Set(listed.nicknames), new Set(["Світлячок", "Сонячний_Кіт"]));
  assert.equal(JSON.stringify(listed).includes("old-browser-id"), false, "API list does not expose browser IDs");
});

test("/api/complete-setup: відхиляє незавершені або некоректні дані та працює без Durable Object", async () => {
  const env = { COMPLETED_SETUP_COUNTER: memoryCompletedCounter() };
  const id = "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb";
  for (const nickname of [undefined, "A", "<script>", "x".repeat(25)]) {
    const response = await handleRequest(new Request("https://worker.example/api/complete-setup", {
      method: "POST", body: JSON.stringify({ id, nickname }),
    }), env);
    assert.equal(response.status, 400);
  }
  const badId = await handleRequest(new Request("https://worker.example/api/complete-setup", {
    method: "POST", body: JSON.stringify({ id: "short", nickname: "Олена" }),
  }), env);
  assert.equal(badId.status, 400);
  const noKv = await handleRequest(new Request("https://worker.example/api/complete-setup", {
    method: "POST", body: JSON.stringify({ id, nickname: "Олена" }),
  }), {});
  assert.equal((await noKv.json()).users, null);
  const unavailable = { COMPLETED_SETUP_COUNTER: { idFromName: () => "counter", get: () => ({ fetch: async () => { throw new Error("Temporary storage error"); } }) } };
  const failedWrite = await handleRequest(new Request("https://worker.example/api/complete-setup", {
    method: "POST", body: JSON.stringify({ id, nickname: "Олена" }),
  }), unavailable);
  assert.equal((await failedWrite.json()).users, null, "помилка зберігання не повинна виглядати як успішна реєстрація");
  assert.equal(await normalizeSetupNickname("  Олена  Тест "), "Олена Тест");
  assert.throws(() => normalizeSetupNickname(" "), /Введіть свій нік/);
});

test("/api/ping: відхиляє некоректні id, не-POST запити та не ламається без KV", async () => {
  const env = { KV_BINDING: memoryKv() };
  for (const id of ["", "short", "has spaces in it 1234567", "../../etc/passwd-1234567", 12345678901234567, null]) {
    const response = await handleRequest(ping(id), env);
    assert.equal(response.status, 400, `id ${JSON.stringify(id)} має бути відхилений`);
  }
  assert.equal(env.KV_BINDING.entries.size, 0);
  const badJson = await handleRequest(new Request("https://worker.example/api/ping", { method: "POST", body: "{" }), env);
  assert.equal(badJson.status, 400);
  const get = await handleRequest(new Request("https://worker.example/api/ping"), env);
  assert.equal(get.status, 405);
  const options = await handleRequest(new Request("https://worker.example/api/ping", { method: "OPTIONS" }), env);
  assert.equal(options.status, 204);
  assert.equal(options.headers.get("Access-Control-Allow-Methods"), "POST, OPTIONS");
  const noKv = await handleRequest(ping("aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb"), {});
  assert.equal(noKv.status, 200);
  assert.equal((await noKv.json()).users, null);
});

test("Durable Object serializes concurrent registrations for the same ID", async () => {
  const env = { COMPLETED_SETUP_COUNTER: memoryCompletedCounter() };
  const id = "aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb";
  const responses = await Promise.all(Array.from({ length: 20 }, () => handleRequest(new Request("https://worker.example/api/complete-setup", {
    method: "POST", body: JSON.stringify({ id, nickname: "Олена" }),
  }), env)));
  const results = await Promise.all(responses.map((response) => response.json()));
  assert.equal(results.filter((result) => result.isNew).length, 1);
  assert.equal(results.at(-1).users, 1);
  assert.equal(env.COMPLETED_SETUP_COUNTER.entries.get("v2:count"), 1);
});

test("recountUsers: точно перераховує користувачів по сторінках KV і виправляє лічильник", async () => {
  const kv = memoryKv();
  for (let index = 0; index < 5; index += 1) kv.entries.set(`user:device-number-${index}-padding`, "2026-11-09");
  kv.entries.set("channel:abc", "{}");
  kv.entries.set("stats:users", "2");
  assert.equal(await recountUsers({ KV_BINDING: kv }), 5);
  assert.equal(kv.entries.get("stats:users"), "5");
  assert.equal(await recountUsers({}), null);
});


test("завантажувач зупиняє потік зображення, щойно перевищено межу розміру", async () => {
  const response = new Response(new Uint8Array(10));
  await assert.rejects(() => readLimitedResponseBytes(response, 5), /завелике/);
});

test("завантажувач повертає байти, якщо розмір зображення в межах ліміту", async () => {
  const expected = new Uint8Array([1, 2, 3]);
  const actual = await readLimitedResponseBytes(new Response(expected), 3);
  assert.deepEqual([...actual], [...expected]);
});


test("OCR чергує багато ключів і зупиняється на першому валідному розпізнаванні", async () => {
  const acceptedText = Array.from({ length: 12 }, (_, index) => `${Math.floor(index / 2) + 1}.${index % 2 + 1} | 00:00 - 02:00 | 04:00 - 06:00`).join("\n");
  const calls = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    calls.push(options.headers.apikey);
    if (options.headers.apikey === "key-4") return Response.json({ ParsedResults: [{ ParsedText: acceptedText }] });
    return Response.json({ IsErroredOnProcessing: true, ErrorMessage: ["test failure"] });
  };
  try {
    const keys = Array.from({ length: 50 }, (_, index) => `key-${index + 1}`);
    const result = await callOcrSpace(new Uint8Array([1, 2, 3]), "image/jpeg", keys, 2, parseSumyOcr);
    assert.deepEqual(calls, ["key-3", "key-4"]);
    assert.equal(Object.keys(result.value).length, 12);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("parseQueues: розпізнає тире, відсутні та немає як явну відсутність відключень", () => {
  const sample = `
Черга 1.1: —
Черга 1.2: -
Черга 2.1: відсутні
Черга 2.2: немає
Черга 3.1: без відключень
Черга 3.2: 08:00 - 10:00
`;
  const parsed = parseQueues(sample);
  assert.deepEqual(parsed["1.1"], []);
  assert.deepEqual(parsed["1.2"], []);
  assert.deepEqual(parsed["2.1"], []);
  assert.deepEqual(parsed["2.2"], []);
  assert.deepEqual(parsed["3.1"], []);
  assert.deepEqual(parsed["3.2"], [{ start: 480, end: 600 }]);
});

test("isScheduleCancellation: розпізнає повідомлення про повне скасування графіка", () => {
  assert.equal(isScheduleCancellation("За розпорядженням НЕК Укренерго графіки погодинних відключень на сьогодні скасовано"), true);
  assert.equal(isScheduleCancellation("О 12:50 ГПВ скасовано до окремого розпорядження"), true);
  assert.equal(isScheduleCancellation("Сьогодні відключень не буде"), true);
  assert.equal(isScheduleCancellation("Графік відключень на 18.11: Черга 1.1: 08-10"), false);
});

test("extractEffectiveMinutes: витягує час станом на, з або о з тексту повідомлення або дати допису", () => {
  assert.equal(extractEffectiveMinutes("зміни до графіка станом на 12:50 18.11.2026", null, 0), 12 * 60 + 50);
  assert.equal(extractEffectiveMinutes("з 12:50 без відключень", null, 0), 12 * 60 + 50);
  assert.equal(extractEffectiveMinutes("о 13:15 відновлено живлення", null, 0), 13 * 60 + 15);
  // Fallback to postedAt (10:50 UTC = 12:50 Kyiv time in winter UTC+2)
  assert.equal(extractEffectiveMinutes("просто графік", "2026-11-18T10:50:00.000Z", 0), 12 * 60 + 50);
});

test("parseTelegramHtml: зберігає минулі відключення та обрізає активне о 12:50 при скасуванні графіка", () => {
  const html = `
<div class="tgme_widget_message_wrap">
  <div class="tgme_widget_message_text">На 18.11.2026 графік відключень:<br>Черга 1.1: 08-10, 12-14, 16-18, 20-22</div>
  <time datetime="2026-11-18T04:00:00+00:00"></time>
</div>
<div class="tgme_widget_message_wrap">
  <div class="tgme_widget_message_text">На 18.11.2026 зміни станом на 12:50:<br>Черга 1.1: без відключень</div>
  <time datetime="2026-11-18T10:50:00+00:00"></time>
</div>
`;
  const result = parseTelegramHtml(html, { channel: "test_channel", now: new Date("2026-11-18T11:00:00.000Z") });
  const today = result.today;
  // 08-10 (480-600) завершилося в минулому -> збережено повністю.
  // 12-14 (720-840) було активним на момент 12:50 (770) -> обрізано до 12:50 (720-770, 50 хвилин).
  // Майбутні (16-18, 20-22) скасовано.
  assert.deepEqual(result.schedules[today].queues["1.1"], [
    { start: 480, end: 600 },
    { start: 720, end: 770 },
  ]);
});

test("parseTelegramHtml: загальне повідомлення про скасування графіка зберігає ранкові відключення та обрізає активне", () => {
  const html = `
<div class="tgme_widget_message_wrap">
  <div class="tgme_widget_message_text">На 18.11.2026 графік:<br>Черга 1.1: 08-10, 12-14, 18-20</div>
  <time datetime="2026-11-18T04:00:00+00:00"></time>
</div>
<div class="tgme_widget_message_wrap">
  <div class="tgme_widget_message_text">Шановні споживачі! О 12:50 за розпорядженням НЕК Укренерго графіки погодинних відключень на 18.11.2026 скасовано!</div>
  <time datetime="2026-11-18T10:50:00+00:00"></time>
</div>
`;
  const result = parseTelegramHtml(html, { channel: "test_channel", now: new Date("2026-11-18T11:00:00.000Z") });
  const today = result.today;
  assert.deepEqual(result.schedules[today].queues["1.1"], [
    { start: 480, end: 600 },
    { start: 720, end: 770 },
  ]);
});

test("extractScheduleDates: розпізнає дату на завтра словами та назвами місяців", () => {
  const ref = "2026-11-19";
  assert.deepEqual(extractScheduleDates("Графік відключень на завтра:\nЧерга 1.1: 10-12", ref), ["2026-11-20"]);
  assert.deepEqual(extractScheduleDates("Графік відключень на наступну добу:\nЧерга 1.1: 10-12", ref), ["2026-11-20"]);
  assert.deepEqual(extractScheduleDates("Графік відключень на 20 листопада:\nЧерга 1.1: 10-12", ref), ["2026-11-20"]);
  assert.deepEqual(extractScheduleDates("Графік на сьогодні:\nЧерга 1.1: 10-12", ref), ["2026-11-19"]);
  assert.deepEqual(extractScheduleDates("Графік на 19 листопада 2026:\nЧерга 1.1: 10-12", ref), ["2026-11-19"]);
});

test("parseTelegramHtml: ранковий графік 2 через 2 скасовано о 07:30, перевірка о 15:00 не показує відключень між 07:30 і 15:00, а графік на завтра зберігається", () => {
  const html = `
<div class="tgme_widget_message_wrap">
  <div class="tgme_widget_message_text">На 19.11.2026 графік відключень 2 через 2:<br>Черга 1.1: 06-08, 10-12, 14-16, 18-20, 22-24</div>
  <time datetime="2026-11-19T05:00:00+00:00"></time>
</div>
<div class="tgme_widget_message_wrap">
  <div class="tgme_widget_message_text">Увага! О 07:30 за розпорядженням НЕК Укренерго графік погодинних відключень на сьогодні скасовано!</div>
  <time datetime="2026-11-19T05:30:00+00:00"></time>
</div>
<div class="tgme_widget_message_wrap">
  <div class="tgme_widget_message_text">Оприлюднено графік погодинних відключень на завтра, 20 листопада:<br>Черга 1.1: 08-10, 12-14</div>
  <time datetime="2026-11-19T12:00:00+00:00"></time>
</div>
`;
  const result = parseTelegramHtml(html, { channel: "test_channel", now: new Date("2026-11-19T13:00:00.000Z") }); // 15:00 Kyiv
  const today = "2026-11-19";
  const tomorrow = "2026-11-20";

  assert.equal(result.today, today);
  assert.equal(result.tomorrow, tomorrow);

  // На сьогодні: відключення 06-08 обрізано до 07:30 (360-450).
  // Відключення 10-12 та 14-16 НЕ відновлюються, бо графік було скасовано о 07:30.
  assert.deepEqual(result.schedules[today].queues["1.1"], [
    { start: 360, end: 450 },
  ]);

  // На завтра: графік 08-10 (480-600) та 12-14 (720-840) не пропущено й збережено повністю.
  assert.deepEqual(result.schedules[tomorrow].queues["1.1"], [
    { start: 480, end: 600 },
    { start: 720, end: 840 },
  ]);
});

test("Кіровоградська область: якщо черги немає в списку або вона пуста — відключень не буде", () => {
  const html = `<html><head><meta property="og:title" content="Світло"></head><body>${messageBlock(
    "24.11.2026 Графік відключень:\nЧерга 1.1: 04-06, 12-14\nЧерга 1.2:\nЧерга 2.1: -\nЧерга 2.2: відключень немає",
    "2026-11-24T06:00:00+00:00",
    1
  )}</body></html>`;
  const result = parseTelegramHtml(html, { channel: "SvitloMalovyskivskohoRaionu", now: new Date("2026-11-24T06:00:00Z") });
  const schedule = result.schedules["2026-11-24"];
  assert.ok(schedule, "розклад на дату знайдено");
  // Черга з інтервалами
  assert.deepEqual(schedule.queues["1.1"], [{ start: 240, end: 360 }, { start: 720, end: 840 }]);
  // Черга пуста
  assert.deepEqual(schedule.queues["1.2"], []);
  // Черга з прочерком
  assert.deepEqual(schedule.queues["2.1"], []);
  // Черга з текстом "відключень немає"
  assert.deepEqual(schedule.queues["2.2"], []);
  // Черги, яких взагалі немає в повідомленні (3.1-6.2), мають порожній масив відключень (відключень не буде)
  assert.deepEqual(schedule.queues["3.1"], []);
  assert.deepEqual(schedule.queues["6.2"], []);
  assert.equal(Object.keys(schedule.queues).length, 12);
});


test("/api/complete-setup: stores lastSeen on registration and refreshes it on later visits", async () => {
  const counter = memoryCompletedCounter();
  const env = { COMPLETED_SETUP_COUNTER: counter };
  const id = "last-seen-browser-id-123456";
  const register = () => handleRequest(new Request("https://worker.example/api/complete-setup", {
    method: "POST", body: JSON.stringify({ id, nickname: "Олена" }),
  }), env);
  const list = async () => (await (await handleRequest(new Request("https://worker.example/api/completed-settings/nicknames"), env)).json()).entries;

  assert.equal((await (await register()).json()).isNew, true);
  const [first] = await list();
  assert.equal(first.nickname, "Олена");
  assert.ok(Number.isFinite(Date.parse(first.lastSeen)));

  // Повторний вхід одразу після першого не перезаписує час (захист від зайвих записів).
  assert.equal((await (await register()).json()).isNew, false);
  assert.equal((await list())[0].lastSeen, first.lastSeen);

  // Через 10 хвилин час оновлюється.
  const key = `v2:user:${id}`;
  const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  counter.entries.set(key, { ...counter.entries.get(key), lastSeen: old });
  await register();
  const [updated] = await list();
  assert.ok(Date.parse(updated.lastSeen) > Date.parse(old));
});


function freshChannelHtml() {
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
  const get = (type) => parts.find((part) => part.type === type)?.value;
  const dateText = `${get("day")}.${get("month")}.${get("year")}`;
  const queues = Array.from({ length: 12 }, (_, index) => `Черга ${Math.floor(index / 2) + 1}.${index % 2 + 1}: ${String(2 + index * 2).padStart(2, "0")}-${String(3 + index * 2).padStart(2, "0")}`).join("\n");
  return `<html><head><meta property="og:title" content="Тест"></head><body>${messageBlock(`${dateText} графік\n${queues}`, now.toISOString(), 1)}</body></html>`;
}

async function withCountedFetch(run) {
  const originalFetch = globalThis.fetch;
  const counter = { calls: 0 };
  globalThis.fetch = async () => {
    counter.calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    return new Response(freshChannelHtml());
  };
  try { await run(counter); } finally { globalThis.fetch = originalFetch; }
}

const SCHEDULE_URL = "https://worker.example/api/schedule?channel=example_channel";

test("кеш джерела: свіжі дані не викликають Telegram, а ручне оновлення обмежене порогом", async () => {
  const kv = memoryKv();
  await withCountedFetch(async (counter) => {
    await handleRequest(new Request(SCHEDULE_URL), { KV_BINDING: kv });
    assert.equal(counter.calls, 1);
    await handleRequest(new Request(SCHEDULE_URL), { KV_BINDING: kv });
    await handleRequest(new Request(`${SCHEDULE_URL}&refresh=1`), { KV_BINDING: kv });
    assert.equal(counter.calls, 1);

    ageSourceCaches(kv, 240); // старше порогу ручного оновлення, але в межах кешу
    await handleRequest(new Request(SCHEDULE_URL), { KV_BINDING: kv });
    assert.equal(counter.calls, 1);
    await handleRequest(new Request(`${SCHEDULE_URL}&refresh=1`), { KV_BINDING: kv });
    assert.equal(counter.calls, 2);

    ageSourceCaches(kv, 700); // кеш прострочений
    await handleRequest(new Request(SCHEDULE_URL), { KV_BINDING: kv });
    assert.equal(counter.calls, 3);
  });
});

test("одночасні запити до одного джерела ділять один запит до Telegram", async () => {
  const kv = memoryKv();
  await withCountedFetch(async (counter) => {
    const responses = await Promise.all(Array.from({ length: 10 }, () => handleRequest(new Request(SCHEDULE_URL), { KV_BINDING: kv })));
    assert.ok(responses.every((response) => response.status === 200));
    assert.equal(counter.calls, 1);
  });
});

test("історія черг у KV не переписується, якщо список черг не змінився", async () => {
  const kv = memoryKv();
  const writes = [];
  const originalPut = kv.put;
  kv.put = async (key, value, options) => { writes.push(key); return originalPut.call(kv, key, value, options); };
  await withCountedFetch(async () => {
    await handleRequest(new Request(SCHEDULE_URL), { KV_BINDING: kv });
    ageSourceCaches(kv, 700);
    writes.length = 0;
    await handleRequest(new Request(SCHEDULE_URL), { KV_BINDING: kv });
    assert.equal(writes.filter((key) => key.startsWith("channel:")).length, 1);
    assert.equal(writes.filter((key) => key.startsWith("queues:")).length, 0);
  });
});

test("cron більше не опитує Telegram, а лише перераховує користувачів", async () => {
  const kv = memoryKv();
  kv.entries.set("user:aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb", "1");
  const waits = [];
  await withCountedFetch(async (counter) => {
    worker.scheduled({ scheduledTime: Date.now() }, { KV_BINDING: kv }, { waitUntil: (promise) => waits.push(promise) });
    await Promise.all(waits);
    assert.equal(counter.calls, 0);
  });
  assert.equal(await kv.get("stats:users"), "1");
});


function kyivDateString(offsetDays = 0) {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Kyiv", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const get = (type) => Number(parts.find((part) => part.type === type).value);
  const date = new Date(Date.UTC(get("year"), get("month") - 1, get("day") + offsetDays));
  return date.toISOString().slice(0, 10);
}

function yasnoPayload(queueNames) {
  const entry = (offsetDays) => ({
    status: "ScheduleApplies",
    date: `${kyivDateString(offsetDays)}T00:00:00+02:00`,
    slots: [{ start: 0, end: 600, type: "NotPlanned" }, { start: 600, end: 720, type: "Definite" }, { start: 720, end: 1440, type: "NotPlanned" }],
  });
  return Object.fromEntries(queueNames.map((queue) => [queue, { today: entry(0), tomorrow: entry(1), updatedOn: "2026-12-06T10:00:00+00:00" }]));
}

const DNEM_18_QUEUES = Array.from({ length: 18 }, (_, index) => `${index + 1}.1`);
const LEGACY_12_QUEUES = Array.from({ length: 12 }, (_, index) => `${Math.floor(index / 2) + 1}.${index % 2 + 1}`);

test("ДнЕМ: приймає нову схему з 18 черг і стару з 12, ЦЕК лишається строгим", () => {
  const dnem = normalizeYasno(yasnoPayload(DNEM_18_QUEUES), "source-dnipro-dtem");
  const [date] = Object.keys(dnem.schedules);
  assert.equal(Object.keys(dnem.schedules[date].queues).length, 18);
  assert.deepEqual(dnem.schedules[date].queues["18.1"], [{ start: 600, end: 720 }]);
  assert.equal(Object.keys(normalizeYasno(yasnoPayload(LEGACY_12_QUEUES), "source-dnipro-dtem").schedules[date].queues).length, 12);
  assert.throws(() => normalizeYasno(yasnoPayload(DNEM_18_QUEUES), "source-dnipro-cek"), /відсутні черги/);
  assert.throws(() => normalizeYasno(yasnoPayload(LEGACY_12_QUEUES.slice(1)), "source-dnipro-cek"), /відсутні черги/);
  assert.throws(() => normalizeYasno(yasnoPayload(DNEM_18_QUEUES.slice(0, 5)), "source-dnipro-dtem"), /відсутні черги/);
});

test("ДнЕМ через API: у відповіді рівно 18 черг без зайвих старих черг і з правильним knownQueues", async () => {
  const kv = memoryKv();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify(yasnoPayload(DNEM_18_QUEUES)));
  try {
    const url = "https://worker.example/api/schedule?channel=" + encodeURIComponent("https://app.yasno.ua/api/blackout-service/public/shutdowns/regions/3/dsos/301/planned-outages");
    const result = await (await handleRequest(new Request(url), { KV_BINDING: kv })).json();
    assert.deepEqual(result.knownQueues, DNEM_18_QUEUES);
    for (const schedule of Object.values(result.schedules)) assert.deepEqual(Object.keys(schedule.queues).sort(), [...DNEM_18_QUEUES].sort());
  } finally {
    globalThis.fetch = originalFetch;
  }
});

function fixture(name) {
  return JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));
}

test("Миколаївобленерго: розбирає реальні відповіді API у 12 черг ГПВ", () => {
  const now = new Date("2026-10-17T09:00:00Z");
  const result = normalizeMykolaiv(fixture("mykolaiv_queues"), fixture("mykolaiv_series"), fixture("mykolaiv_active"), now);
  assert.equal(result.channel, "source-mykolaiv");
  assert.deepEqual(Object.keys(result.schedules), ["2026-10-17"]);
  const { queues, postedAt } = result.schedules["2026-10-17"];
  assert.equal(Object.keys(queues).length, 12);
  assert.deepEqual(queues["1.1"], [{ start: 600, end: 750 }]);
  assert.deepEqual(queues["4.1"], [{ start: 750, end: 960 }]);
  assert.deepEqual(queues["6.2"], [{ start: 1170, end: 1350 }]);
  assert.equal(postedAt, "2026-10-17T07:42:53.000Z");
});

test("Миколаївобленерго: невідомий тип клітинки, чужа дата чи неповний список черг не показуються", () => {
  const now = new Date("2026-10-17T09:00:00Z");
  const queues = fixture("mykolaiv_queues");
  const series = fixture("mykolaiv_series");
  const active = fixture("mykolaiv_active");
  const broken = structuredClone(active);
  broken[0].series[0].type = "SOMETHING_NEW";
  assert.deepEqual(normalizeMykolaiv(queues, series, broken, now).schedules, {});
  assert.deepEqual(normalizeMykolaiv(queues, series, active, new Date("2026-10-20T09:00:00Z")).schedules, {});
  assert.throws(() => normalizeMykolaiv(queues.slice(1), series, active, now), /відсутні черги/);
  assert.throws(() => normalizeMykolaiv({}, series, active, now), /некоректні/);
});

test("Львівобленерго: розбирає текстовий графік із реальної відповіді API", () => {
  const now = new Date("2026-10-17T09:00:00Z");
  const result = normalizeLviv(fixture("loe_menu"), now);
  assert.equal(result.channel, "source-lviv");
  assert.deepEqual(Object.keys(result.schedules), ["2026-10-17"]);
  const { queues, postedAt } = result.schedules["2026-10-17"];
  assert.equal(Object.keys(queues).length, 12);
  assert.deepEqual(queues["1.1"], [{ start: 1200, end: 1350 }]);
  assert.deepEqual(queues["4.2"], [{ start: 600, end: 720 }, { start: 1260, end: 1350 }]);
  assert.equal(postedAt, "2026-10-17T07:59:00.000Z");
});

test("Львівобленерго: «електроенергія є», перехід через північ; нерозпізнана група скасовує день", () => {
  const html = (mutate) => {
    const lines = LEGACY_12_QUEUES.map((queue) => `<p>Група ${queue}. Електроенергії немає з 10:00 до 12:00.</p>`);
    return `<div><p><b>Графік погодинних відключень на 17.10.2026</b></p>${mutate(lines).join("")}</div>`;
  };
  const menu = (rawHtml) => ({ "hydra:member": [{ type: "photo-grafic", menuItems: [{ rawHtml }] }] });
  const now = new Date("2026-10-17T09:00:00Z");
  const ok = normalizeLviv(menu(html((lines) => { lines[0] = "<p>Група 1.1. Електроенергія є.</p>"; lines[1] = "<p>Група 1.2. Електроенергії немає з 21:00 до 02:00.</p>"; return lines; })), now);
  assert.deepEqual(ok.schedules["2026-10-17"].queues["1.1"], []);
  assert.deepEqual(ok.schedules["2026-10-17"].queues["1.2"], [{ start: 1260, end: 1440 }]);
  assert.deepEqual(normalizeLviv(menu(html((lines) => { lines[3] = "<p>Група 2.2. Інформація уточнюється.</p>"; return lines; })), now).schedules, {});
  assert.deepEqual(normalizeLviv(menu(html((lines) => lines.slice(1))), now).schedules, {});
  assert.throws(() => normalizeLviv({ "hydra:member": [] }, now), /немає меню/);
});

test("normalizeChannel: розпізнає офіційні джерела Миколаївобленерго та Львівобленерго", () => {
  assert.equal(normalizeChannel("https://off.energy.mk.ua/api/v2/schedule/active").sourceId, "source-mykolaiv");
  assert.equal(normalizeChannel("https://api.loe.lviv.ua/api/menus?page=1&type=photo-grafic").sourceId, "source-lviv");
  assert.throws(() => normalizeChannel("https://off.energy.mk.ua/api/other"));
});
