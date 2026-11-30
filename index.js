const TelegramBot = require("node-telegram-bot-api");
const { execFile } = require("child_process");
const util = require("util");
const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

const run = util.promisify(execFile);
const TOKEN = process.env.BOT_TOKEN; // التوكن من BotFather
if (!TOKEN) {
  console.error("BOT_TOKEN is missing");
  process.exit(1);
}

const bot = new TelegramBot(TOKEN, { polling: true });
const MAX_UPLOAD = 50 * 1024 * 1024; // حد تلغرام للبوتات
const URL_RE = /https?:\/\/\S+/;
const FORMATS = ["mp4", "mkv", "avi", "webm", "mov", "mp3", "gif"];
const state = new Map(); // chatId -> { url, fileId }

// كوكيز اختيارية (تفيد مع فيسبوك/إنستغرام): ضع محتوى cookies.txt في متغير COOKIES_TXT
const COOKIES_FILE = path.join(os.tmpdir(), "cookies.txt");
const HAS_COOKIES = !!process.env.COOKIES_TXT;
if (HAS_COOKIES) fs.writeFileSync(COOKIES_FILE, process.env.COOKIES_TXT);

// ---------- التحميل والتحويل ----------
async function download(url, mode, dir) {
  const args = [
    "--no-playlist",
    "--force-ipv4",
    "--retries", "3",
    "--user-agent",
    "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36",
    "-o", path.join(dir, "%(title).60s.%(ext)s"),
  ];
  if (HAS_COOKIES) args.push("--cookies", COOKIES_FILE);
  if (mode === "mp3") {
    args.push("-x", "--audio-format", "mp3");
  } else {
    const h = mode === "best" ? 1080 : mode;
    // نبدأ بملف واحد جاهز (بلا دمج) لتخفيف الضغط على الذاكرة
    args.push(
      "-f",
      `best[height<=${h}][ext=mp4]/best[height<=${h}]/bestvideo[height<=${h}]+bestaudio/best`,
      "--merge-output-format", "mp4"
    );
  }
  args.push(url);
  try {
    await run("yt-dlp", args, { maxBuffer: 1024 * 1024 * 20, timeout: 10 * 60 * 1000 });
  } catch (e) {
    const lines = String(e.stderr || e.message || "").split("\n");
    const err = lines.filter((l) => l.includes("ERROR")).pop() || lines.filter(Boolean).pop() || "unknown error";
    throw new Error(err.slice(0, 400));
  }
  const files = fs.readdirSync(dir).map((f) => path.join(dir, f));
  if (!files.length) throw new Error("لم يتم إنشاء أي ملف");
  files.sort((a, b) => fs.statSync(b).size - fs.statSync(a).size);
  return files[0];
}

async function convert(src, fmt, dir) {
  const dst = path.join(dir, `output.${fmt}`);
  let args;
  if (fmt === "mp3") {
    args = ["-y", "-i", src, "-vn", "-acodec", "libmp3lame", "-q:a", "2", dst];
  } else if (fmt === "gif") {
    args = ["-y", "-i", src, "-t", "15", "-vf", "fps=12,scale=480:-1", dst];
  } else if (fmt === "webm") {
    args = ["-y", "-i", src, "-c:v", "libvpx", "-b:v", "1M", "-c:a", "libvorbis", dst];
  } else if (["mp4", "mov", "mkv"].includes(fmt)) {
    args = ["-y", "-i", src, "-c:v", "libx264", "-preset", "veryfast", "-c:a", "aac", dst];
  } else {
    args = ["-y", "-i", src, dst];
  }
  await run("ffmpeg", args, { maxBuffer: 1024 * 1024 * 20 });
  return dst;
}

async function sendResult(chatId, file) {
  if (fs.statSync(file).size > MAX_UPLOAD) {
    await bot.sendMessage(chatId, "⚠️ الملف أكبر من 50MB (حد تلغرام). جرّب جودة أقل.");
    return;
  }
  const ext = path.extname(file).slice(1).toLowerCase();
  const stream = fs.createReadStream(file);
  if (ext === "mp3") await bot.sendAudio(chatId, stream);
  else if (ext === "gif") await bot.sendAnimation(chatId, stream);
  else if (ext === "mp4") await bot.sendVideo(chatId, stream, { supports_streaming: true });
  else await bot.sendDocument(chatId, stream);
}

// ---------- الأوامر ----------
bot.onText(/^\/start/, (msg) => {
  bot.sendMessage(
    msg.chat.id,
    "👋 مرحبا!\n\n" +
      "📥 ابعثلي رابط فيديو من أي موقع (يوتيوب، تيك توك، فيسبوك، إنستغرام...) وأحمّلو لك.\n" +
      "🔄 ابعثلي فيديو (حتى 20MB) وأحوّلو لأي صيغة."
  );
});

bot.on("message", (msg) => {
  const chatId = msg.chat.id;
  const media = msg.video || msg.animation || msg.video_note ||
    (msg.document && (msg.document.mime_type || "").startsWith("video/") ? msg.document : null);

  if (media) {
    const s = state.get(chatId) || {};
    s.fileId = media.file_id;
    state.set(chatId, s);
    const rows = [];
    for (let i = 0; i < FORMATS.length; i += 3) {
      rows.push(
        FORMATS.slice(i, i + 3).map((f) => ({ text: f.toUpperCase(), callback_data: `cv:${f}` }))
      );
    }
    bot.sendMessage(chatId, "حوّلو لأي صيغة؟", { reply_markup: { inline_keyboard: rows } });
    return;
  }

  if (msg.text && !msg.text.startsWith("/")) {
    const m = msg.text.match(URL_RE);
    if (!m) return bot.sendMessage(chatId, "ابعث رابط صحيح يبدأ بـ http");
    const s = state.get(chatId) || {};
    s.url = m[0];
    state.set(chatId, s);
    bot.sendMessage(chatId, "اختار الجودة:", {
      reply_markup: {
        inline_keyboard: [
          [{ text: "🎬 أفضل جودة", callback_data: "dl:best" }, { text: "720p", callback_data: "dl:720" }],
          [{ text: "480p", callback_data: "dl:480" }, { text: "360p", callback_data: "dl:360" }],
          [{ text: "🎵 صوت MP3", callback_data: "dl:mp3" }],
        ],
      },
    });
  }
});

bot.on("callback_query", async (q) => {
  const chatId = q.message.chat.id;
  const opts = { chat_id: chatId, message_id: q.message.message_id };
  const [kind, value] = q.data.split(":");
  const s = state.get(chatId) || {};
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vb-"));
  try {
    await bot.answerCallbackQuery(q.id);
    await bot.editMessageText("⏳ جاري المعالجة...", opts);
    let file;
    if (kind === "dl") {
      if (!s.url) return bot.editMessageText("ابعث الرابط من جديد.", opts);
      file = await download(s.url, value, dir);
    } else {
      if (!s.fileId) return bot.editMessageText("ابعث الفيديو من جديد.", opts);
      const src = await bot.downloadFile(s.fileId, dir);
      file = await convert(src, value, dir);
    }
    await sendResult(chatId, file);
    await bot.editMessageText("✅ تم!", opts);
  } catch (e) {
    console.error(e);
    bot.editMessageText(`❌ صرا مشكل:\n${String(e.message).slice(0, 500)}`, opts)
      .catch(() => {});
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

bot.on("polling_error", (e) => console.error("polling_error:", e.message));

// سيرفر صغير لبعض الاستضافات المجانية اللي تطلب Port
http
  .createServer((req, res) => res.end("ok"))
  .listen(process.env.PORT || 8080);
