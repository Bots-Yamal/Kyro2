
const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  downloadContentFromMessage
} = require("@whiskeysockets/baileys");

const pino = require("pino");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const config = require("./config");

for (const dir of [config.tempDir, config.sessionDir]) {
  fs.mkdirSync(dir, { recursive: true });
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

let reconnecting = false;

// OBTENER VERSIÓN RECOMENDADA DE BAILEYS
async function getWhatsAppVersion() {
  const result = await fetchLatestBaileysVersion();

  if (!result?.version) {
    throw new Error("No se pudo obtener una versión compatible.");
  }

  console.log(
    "Versión de Baileys:",
    result.version.join("."),
    "| Última:",
    result.isLatest
  );

  return result.version;
}

// EJECUTAR FFMPEG
function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ["ignore", "ignore", "pipe"]
    });

    let errorText = "";

    child.stderr.on("data", data => {
      errorText += data.toString();
    });

    child.on("error", reject);

    child.on("close", code => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(
          errorText.slice(-1200) ||
          `${command} terminó con código ${code}`
        ));
      }
    });
  });
}

// CONVERTIR STREAM A BUFFER
async function streamToBuffer(stream) {
  const chunks = [];

  for await (const chunk of stream) {
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}

// DETECTAR ARCHIVOS
function getMedia(message) {
  const m = message.message || {};
  const quoted = m.extendedTextMessage?.contextInfo?.quotedMessage;
  const source = quoted || m;

  if (source.imageMessage) {
    return { type: "image", node: source.imageMessage };
  }

  if (source.videoMessage) {
    return { type: "video", node: source.videoMessage };
  }

  if (source.documentMessage) {
    return { type: "document", node: source.documentMessage };
  }

  return null;
}

// DESCARGAR ARCHIVOS
async function downloadMedia(media) {
  const stream = await downloadContentFromMessage(
    media.node,
    media.type
  );

  const buffer = await streamToBuffer(stream);

  if (buffer.length > config.maxFileBytes) {
    throw new Error("El archivo supera el límite permitido de 15 MB.");
  }

  return buffer;
}

// EXTENSIONES
function safeExt(mime, fallback) {
  const map = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "video/mp4": ".mp4",
    "audio/mpeg": ".mp3",
    "audio/mp4": ".m4a",
    "audio/ogg": ".ogg",
    "audio/aac": ".aac"
  };

  return map[mime] || fallback;
}

// INICIAR KYRO
async function startBot() {
  const { state, saveCreds } =
    await useMultiFileAuthState(config.sessionDir);

  const version = await getWhatsAppVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "silent" }),
    browser: ["Kyro", "Chrome", "1.0.0"],
    printQRInTerminal: false,
    generateHighQualityLinkPreview: false
  });

  let pairingRequested = false;

  sock.ev.on("creds.update", saveCreds);

  // CONEXIÓN Y VINCULACIÓN
  sock.ev.on("connection.update", async update => {
    const { connection, lastDisconnect } = update;

    // SOLICITAR CÓDIGO DE VINCULACIÓN
    if (
      update.qr &&
      !state.creds.registered &&
      !pairingRequested
    ) {
      pairingRequested = true;

      const phoneNumber = (process.env.PHONE_NUMBER || "")
        .replace(/\D/g, "");

      if (!phoneNumber) {
        console.error("❌ Falta configurar PHONE_NUMBER.");
      } else {
        try {
          console.log("Solicitando código de vinculación...");

          const code = await sock.requestPairingCode(phoneNumber);

          console.log("\n╔════════════════════════════╗");
          console.log("       💜 KYRO - VINCULACIÓN");
          console.log("      Código:", code);
          console.log("╚════════════════════════════╝\n");

          console.log("Introducí el código en WhatsApp.");

        } catch (error) {
          pairingRequested = false;

          console.error(
            "❌ Error al generar el código:",
            error.message
          );
        }
      }
    }

    if (connection === "connecting") {
      console.log("Conectando con WhatsApp...");
    }

    if (connection === "open") {
      reconnecting = false;
      console.log("✅ KYRO ESTÁ CONECTADO.");
    }

    if (connection === "close") {
      const error = lastDisconnect?.error;
      const code = error?.output?.statusCode;

      console.log("\n❌ WHATSAPP DESCONECTADO");
      console.log("Código:", code);
      console.log("Motivo:", error?.message || "Sin mensaje");
      console.log("Detalles:", error?.output?.payload || error);

      if (code === DisconnectReason.loggedOut) {
        reconnecting = false;

        console.log(
          "La sesión fue cerrada. Hay que volver a vincular."
        );

        return;
      }

      if (reconnecting) return;

      reconnecting = true;

      console.log("Reintentando en 10 segundos...");

      await sleep(10000);

      try {
        reconnecting = false;
        await startBot();
      } catch (error) {
        reconnecting = false;
        console.error("Error al reconectar:", error);
      }
    }
  });

  // RECIBIR MENSAJES
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue;

      const jid = msg.key.remoteJid;

      if (!jid || jid === "status@broadcast") continue;

      const body =
        msg.message.conversation ||
        msg.message.extendedTextMessage?.text ||
        msg.message.imageMessage?.caption ||
        msg.message.videoMessage?.caption ||
        "";

      const command = body.trim().split(/\s+/)[0].toLowerCase();

      if (![".s", ".v", ".sv", ".au", ".menu"].includes(command)) {
        continue;
      }

      const reply = text =>
        sock.sendMessage(jid, { text }, { quoted: msg });

      let inputPath;
      let outputPath;

      try {

        // MENÚ
        if (command === ".menu") {
          await reply(
            "╭━━━〔 💜 KYRO MULTIMEDIA 〕━━━╮\n" +
            "┃\n" +
            "┃ 🖼️ .s  → Sticker de imagen\n" +
            "┃ 🎞️ .v  → Sticker animado sin audio\n" +
            "┃ 🎬 .sv → Video con audio\n" +
            "┃ 🎵 .au → Extraer audio de video\n" +
            "┃ 📋 .menu → Ver este menú\n" +
            "┃\n" +
            "╰━━━━━━━━━━━━━━━━━━━━━━━━━━╯\n\n" +
            "Respondé al archivo con el comando correspondiente."
          );

          continue;
        }

        const media = getMedia(msg);

        if (!media) {
          await reply(
            "⚠️ Respondé a una imagen o video con el comando correspondiente."
          );

          continue;
        }

        const id = `${Date.now()}-${Math.random()
          .toString(36).slice(2, 8)}`;

        const inputMime = media.node.mimetype || "";

        const inputExt = safeExt(
          inputMime,
          media.type === "video" ? ".mp4" : ".bin"
        );

        inputPath = path.join(config.tempDir, id + inputExt);

        const buffer = await downloadMedia(media);

        fs.writeFileSync(inputPath, buffer);

        // STICKER DE IMAGEN
        if (command === ".s") {
          if (media.type !== "image") {
            throw new Error(
              "Para .s necesitás responder a una imagen."
            );
          }

          outputPath = path.join(config.tempDir, id + ".webp");

          await run("ffmpeg", [
            "-y",
            "-i", inputPath,
            "-frames:v", "1",
            "-vf",
            "scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=yuva420p",
            "-c:v", "libwebp",
            "-lossless", "1",
            outputPath
          ]);

          await sock.sendMessage(jid, {
            sticker: fs.readFileSync(outputPath)
          }, { quoted: msg });
        }

        // STICKER ANIMADO
        if (command === ".v") {
          if (media.type !== "video") {
            throw new Error(
              "Para .v necesitás responder a un video."
            );
          }

          outputPath = path.join(config.tempDir, id + ".webp");

          await run("ffmpeg", [
            "-y",
            "-i", inputPath,
            "-an",
            "-t", "6",
            "-vf",
            "fps=15,scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=yuva420p",
            "-loop", "0",
            "-c:v", "libwebp",
            "-quality", "70",
            "-compression_level", "6",
            outputPath
          ]);

          await sock.sendMessage(jid, {
            sticker: fs.readFileSync(outputPath)
          }, { quoted: msg });
        }

        // VIDEO CON AUDIO
        if (command === ".sv") {
          if (media.type !== "video") {
            throw new Error(
              "Para .sv necesitás responder a un video."
            );
          }

          outputPath = path.join(
            config.tempDir,
            id + "-audio.mp4"
          );

          await run("ffmpeg", [
            "-y",
            "-i", inputPath,
            "-t", "10",
            "-vf",
            "scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2",
            "-c:v", "libx264",
            "-preset", "veryfast",
            "-crf", "28",
            "-c:a", "aac",
            "-b:a", "96k",
            "-movflags", "+faststart",
            outputPath
          ]);

          await sock.sendMessage(jid, {
            video: fs.readFileSync(outputPath),
            mimetype: "video/mp4",
            caption: "🎬 Kyro | Video con audio"
          }, { quoted: msg });
        }

        // EXTRAER AUDIO
        if (command === ".au") {
          if (media.type !== "video") {
            throw new Error(
              "Para .au necesitás responder a un video."
            );
          }

          outputPath = path.join(
            config.tempDir,
            id + ".mp3"
          );

          await run("ffmpeg", [
            "-y",
            "-i", inputPath,
            "-vn",
            "-ac", "2",
            "-b:a", "128k",
            outputPath
          ]);

          await sock.sendMessage(jid, {
            audio: fs.readFileSync(outputPath),
            mimetype: "audio/mpeg",
            fileName: "kyro-audio.mp3",
            ptt: false
          }, { quoted: msg });
        }

      } catch (error) {
        console.error("Error procesando comando:", error);

        await reply(
          "❌ No pude procesar ese archivo.\n" +
          (error.message ||
            "Revisá el formato e intentá otra vez.")
        );

      } finally {
        for (const file of [inputPath, outputPath]) {
          if (file && fs.existsSync(file)) {
            try {
              fs.unlinkSync(file);
            } catch {}
          }
        }
      }
    }
  });
}

// ARRANCAR BOT
startBot().catch(error => {
  console.error("No se pudo iniciar Kyro:", error);
  process.exitCode = 1;
});
