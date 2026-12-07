require('dotenv').config();
const express = require('express');
const fs = require('fs');
const path = require('path');
const cron = require('node-cron');
const mongoose = require('mongoose');
const WhatsAppService = require('./services/whatsapp');
const TelegramService = require('./services/telegram');
const ChartService = require('./services/chart');
const newsChecker = require('./services/newsChecker');

const app = express();
const PORT = process.env.PORT || 80;

// Chart images directory
const CHARTS_DIR = path.join(__dirname, 'uploads', 'charts');

// Logging utility
const log = (level, message, data = null) => {
  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] ${level.toUpperCase()}: ${message}`);
  if (data) {
    console.log(JSON.stringify(data, null, 2));
  }
};

// Ensure charts directory exists
if (!fs.existsSync(CHARTS_DIR)) {
  fs.mkdirSync(CHARTS_DIR, { recursive: true });
  log('info', 'Created charts directory', { path: CHARTS_DIR });
}

// Middleware
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(express.text({ type: 'text/plain', limit: '10mb' }));

// Middleware to handle raw JSON and sanitization (TradingView copy-paste fix)
app.use((req, res, next) => {
  if (typeof req.body === 'string' && req.body.trim().startsWith('{')) {
    try {
      // 1. Replace curly quotes (often from copy-paste)
      // 2. Fix nested double quotes if they exist (common TV placeholder issue)
      let sanitizedBody = req.body
        .replace(/[\u201C\u201D\u201E\u201F\u2033\u2036]/g, '"')
        .replace(/[\u2018\u2019\u201A\u201B\u2032\u2035]/g, "'");

      req.body = JSON.parse(sanitizedBody);
    } catch (e) {
      log('warn', 'JSON Parse failed, attempting fallback recovery', { error: e.message });
      
      // Fallback: If it's a "conflicting quotes" issue, we could try a more aggressive fix
      // but it's safer to just log and let the handler deal with it if possible.
    }
  }
  next();
});

// Configuration
const WHATSAPP_GROUP_ID = process.env.WHATSAPP_TO_NUMBERS;
const WHATSAPP_GROUPS = process.env.WHATSAPP_GROUPS; // Comma-separated list of group IDs

// Initialize MongoDB connection
const MONGODB_URI = process.env.MONGODB_URI || process.env.MONGO_URI;
if (MONGODB_URI) {
  mongoose.connect(MONGODB_URI).then(() => {
    log('info', 'MongoDB connected successfully');
  }).catch((error) => {
    log('error', 'MongoDB connection error', { error: error.message });
  });

  mongoose.connection.on('error', (error) => {
    log('error', 'MongoDB connection error', { error: error.message });
  });

  mongoose.connection.on('disconnected', () => {
    log('warn', 'MongoDB disconnected');
  });
} else {
  log('warn', 'MONGODB_URI not set in environment variables');
}

// Initialize services
const whatsappService = new WhatsAppService();
const telegramService = new TelegramService();
const chartService = new ChartService();

// Delivery targets selected by the "gonderim" (or "gönderim") field.
// "vip"    -> Telegram VIP group (+ WhatsApp)
// "analiz" -> Telegram analiz group + analiz channel only
// "vipislem" -> Telegram VIP işlem group only
// "test"   -> Telegram test group only
// missing / anything else -> treated as "test" (safe default)
const DELIVERY_TARGETS = {
  vip: { envKey: 'TELEGRAM_VIP_CHAT_ID', sendWhatsApp: true },
  analiz: {
    envKey: 'TELEGRAM_ANALIZ_CHAT_ID',
    // Extra chats that also receive analiz messages (comma-separated in env)
    extraEnvKey: 'TELEGRAM_ANALIZ_EXTRA_CHAT_IDS',
    defaultExtraChatIds: '-1004480578159',
    sendWhatsApp: false
  },
  vipislem: { envKey: 'TELEGRAM_VIPISLEM_CHAT_ID', defaultChatId: '-1003670454613', sendWhatsApp: false },
  test: { envKey: 'TELEGRAM_TEST_GROUP_CHAT_ID', sendWhatsApp: false }
};

function resolveDelivery(body) {
  const value = String(body.gonderim || body['gönderim'] || '').trim().toLowerCase();
  const mode = Object.hasOwn(DELIVERY_TARGETS, value) ? value : 'test';
  const target = DELIVERY_TARGETS[mode];
  return {
    mode,
    envKey: target.envKey,
    sendWhatsApp: target.sendWhatsApp,
    telegramChatId: process.env[target.envKey] || target.defaultChatId,
    extraChatIds: String((target.extraEnvKey && process.env[target.extraEnvKey]) || target.defaultExtraChatIds || '')
      .split(',')
      .map(id => id.trim())
      .filter(id => id)
  };
}

// Send to the delivery target's extra Telegram chats (e.g. analiz channel).
// Each chat is tried independently; returns per-chat results.
async function sendToExtraTelegramChats(delivery, signalData, chartImage) {
  const extraResults = [];
  for (const chatId of delivery.extraChatIds) {
    try {
      await telegramService.sendFormattedMessage(signalData, chartImage, chatId);
      extraResults.push({ chatId, success: true });
      log('info', `Sent to extra Telegram ${delivery.mode} chat successfully`, { chatId });
    } catch (error) {
      extraResults.push({ chatId, success: false, error: error.message });
      log('error', `Failed to send to extra Telegram ${delivery.mode} chat`, { chatId, error: error.message });
    }
  }
  return extraResults;
}

// ─── NC PIVOT MATRIX automatic report format (additive, does not affect other formats) ───
// Payload: { "msg": "...", "symbol": "XAUUSD", "time": "1D + 1H + 4H", "gönderim": "analiz|vip|vipislem|test" }
// Recognised only when "time" is exactly the multi-timeframe marker "1D + 1H + 4H".
const REPORT_TIME_MARKER = '1D+1H+4H';
const TELEGRAM_CAPTION_LIMIT = 1024;

function isReportPayload(body) {
  return !!(body && body.msg && typeof body.time === 'string' &&
    body.time.replace(/\s+/g, '').toUpperCase() === REPORT_TIME_MARKER);
}

function escapeTelegramHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Sends the report text as-is (no title/KEY: VALUE formatting) with an optional chart image.
async function sendReportToTelegramChat(text, chartImage, chatId) {
  if (chartImage) {
    try {
      if (text.length <= TELEGRAM_CAPTION_LIMIT) {
        return await telegramService.sendPhoto(chartImage, text, 'HTML', chatId);
      }
      // Too long for a caption: send chart first, then the full report as a text message
      await telegramService.sendPhoto(chartImage, '', 'HTML', chatId);
    } catch (error) {
      log('warn', 'Failed to send report chart, sending text only', { chatId, error: error.message });
    }
  }
  return await telegramService.sendMessage(text, 'HTML', chatId);
}

async function handleReportMessage(req, res) {
  try {
    const delivery = resolveDelivery(req.body);
    const symbol = String(req.body.symbol || '').trim();
    const text = escapeTelegramHtml(String(req.body.msg).replace(/\r\n/g, '\n').trim());

    log('info', `NC PIVOT MATRIX report received - sending to Telegram ${delivery.mode}`, { symbol });

    let chartImage = null;
    if (symbol) {
      try {
        const chartResult = await chartService.getChartImage(chartService.formatSymbol(symbol), {
          width: 800,
          height: 600
        });
        if (chartResult && chartResult.buffer) chartImage = chartResult;
      } catch (chartError) {
        log('warn', 'Report chart failed, proceeding without chart', { symbol, error: chartError.message });
      }
    }

    const chatIds = [delivery.telegramChatId, ...delivery.extraChatIds].filter(Boolean);
    if (chatIds.length === 0) {
      throw new Error(`${delivery.envKey} not configured in environment variables`);
    }

    const results = [];
    for (const chatId of chatIds) {
      try {
        await sendReportToTelegramChat(text, chartImage, chatId);
        results.push({ chatId, success: true });
      } catch (error) {
        results.push({ chatId, success: false, error: error.message });
        log('error', 'Failed to send report to Telegram chat', { chatId, error: error.message });
      }
    }

    if (!results.some(r => r.success)) {
      throw new Error('Failed to send report to any Telegram chat');
    }

    res.status(200).json({
      success: true,
      message: `Report sent to Telegram ${delivery.mode}`,
      gonderim: delivery.mode,
      chartIncluded: !!chartImage,
      results,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    log('error', 'Error processing report webhook', { error: error.message, stack: error.stack });
    res.status(500).json({ error: 'Internal server error', message: 'Failed to process report' });
  }
}

// Handle simple text message format
async function handleTextMessage(req, res) {
  try {
    const { msg, symbol } = req.body;

    const delivery = resolveDelivery(req.body);
    const telegramOnly = !delivery.sendWhatsApp;

    // Prepare simple message data
    const messageData = {
      title: req.body.title || (req.body.msg ? req.body.msg.trim() : "Yeni İşlem Önerisi"),
      msg: msg ? msg.trim() : "",
      symbol: symbol ? symbol.trim() : "",
    };

    // Get chart image for the symbol
    let chartImage = null;
    if (messageData.symbol) {
      try {
        const formattedSymbol = chartService.formatSymbol(messageData.symbol);
        log('info', `Fetching chart for symbol: ${formattedSymbol}`);

        // Get chart image with basic options
        const chartOptions = {
          width: 800,
          height: 600,
          time: req.body.time // Pass time parameter for chart URL selection
        };

        const chartResult = await chartService.getChartImage(formattedSymbol, chartOptions);
        if (chartResult && chartResult.buffer) {
          chartImage = chartResult; // For WhatsApp and Telegram (original buffer)

          log('info', 'Chart image captured successfully', {
            sessionAuth: chartService.hasSessionAuth(),
            size: chartResult.buffer.length,
            contentType: chartResult.contentType,
          });
        }
      } catch (chartError) {
        log('warn', 'Failed to generate chart image, proceeding without chart', {
          error: chartError.message,
          symbol: messageData.symbol,
          sessionAuth: chartService.hasSessionAuth()
        });
      }
    }

    // Send results tracking
    const results = {
      whatsapp: null,
      telegram: null
    };

    // Prepare signal data format for both WhatsApp and Telegram
    const signalData = {
      title: messageData.title,
      action: req.body.action || '',
      symbol: messageData.symbol,
      price: req.body.price || '',
      // Include all other properties from the request body
      ...Object.keys(req.body).reduce((acc, key) => {
        const lowerKey = key.toLowerCase();
        // Exclude already processed keys
        if (!['msg', 'symbol', 'phonenumber', 'phonenumbers', 'groupid', 'groupids', 'private', 'test', 'gonderim', 'gönderim', 'time', 'whatsapp', 'telegram', 'signal'].includes(lowerKey)) {
          acc[key] = req.body[key];
        }
        return acc;
      }, {})
    };

    // Telegram-only targets (test / analiz)
    if (telegramOnly) {
      log('info', `"${delivery.mode}" text message detected - sending only to Telegram ${delivery.mode} group`);

      try {
        const chatId = delivery.telegramChatId;
        if (!chatId) {
          throw new Error(`${delivery.envKey} not configured in environment variables`);
        }

        await telegramService.sendFormattedMessage(signalData, chartImage, chatId);
        results.telegram = { success: true, chatId };
        log('info', `Text message sent to Telegram ${delivery.mode} group successfully`, { chatId });
      } catch (telegramError) {
        log('error', `Failed to send ${delivery.mode} text message to Telegram`, {
          error: telegramError.message
        });
        results.telegram = { success: false, error: telegramError.message };
      }

      // Extra chats for this target (analiz -> analiz channel)
      if (delivery.extraChatIds.length > 0) {
        const extra = await sendToExtraTelegramChats(delivery, signalData, chartImage);
        results.telegram.extra = extra;
        if (!results.telegram.success && extra.some(r => r.success)) {
          results.telegram.success = true;
        }
      }

      // Skip WhatsApp for Telegram-only targets
      results.whatsapp = { success: true, skipped: true, reason: `${delivery.mode} message - Telegram only` };
    }
    // VIP message - send to WhatsApp and Telegram VIP group
    else {
      // Send to WhatsApp (with chart image if available)
      try {

        // Save chart image and get URL if available
        let chartImageUrl = null;
        if (chartImage) {
          chartImageUrl = await saveChartImage(chartImage, messageData.symbol);
          if (chartImageUrl) {
            log('info', 'Chart image URL generated', { url: chartImageUrl });
          }
        }

        // Send to configured phone number(s)
        const targetNumbers = ["120363422208338620@g.us", "120363227877129923@g.us"];

        if (targetNumbers) {
          // Use the new multi-number compatible method
          const result = await whatsappService.sendFormattedMessageToPerson(targetNumbers, signalData, chartImageUrl);

          // Handle both single and multiple number results
          if (result.total !== undefined) {
            // Multiple numbers result
            results.whatsapp = {
              success: result.success,
              sentTo: result.succeeded,
              total: result.total,
              failed: result.failed,
              results: result.results
            };
          } else {
            // Single number result (backward compatibility)
            results.whatsapp = {
              success: result.success,
              sentTo: 1,
              total: 1,
              phoneNumber: result.phoneNumber,
              messageId: result.messageId
            };
          }

          log('info', 'Message sent to WhatsApp', {
            total: results.whatsapp.total,
            succeeded: results.whatsapp.sentTo,
            failed: results.whatsapp.failed || 0,
            hasImage: !!chartImageUrl
          });
        } else {
          throw new Error('No WhatsApp phone number configured');
        }
      } catch (whatsappError) {
        log('error', 'Failed to send to WhatsApp', {
          error: whatsappError.message
        });
        results.whatsapp = { success: false, error: whatsappError.message };
      }

      // Send to Telegram VIP group (with chart if available)
      try {
        const vipChatId = delivery.telegramChatId;
        if (!vipChatId) {
          throw new Error('TELEGRAM_VIP_CHAT_ID not configured in environment variables');
        }

        await telegramService.sendFormattedMessage(signalData, chartImage, vipChatId);
        results.telegram = { success: true, chatId: vipChatId };
        log('info', 'Text message sent to Telegram VIP group successfully', {
          chatId: vipChatId,
          chartIncluded: !!chartImage
        });
      } catch (telegramError) {
        log('error', 'Failed to send text to Telegram', {
          error: telegramError.message
        });
        results.telegram = { success: false, error: telegramError.message };
      }
    }

    // Check if at least one service succeeded
    const hasSuccess = results.whatsapp?.success || results.telegram?.success;

    if (!hasSuccess) {
      throw new Error('Failed to send text message to both WhatsApp and Telegram');
    }

    log('info', 'Text message processed successfully', {
      msg: messageData.msg,
      symbol: messageData.symbol,
      gonderim: delivery.mode,
      whatsapp: results.whatsapp.success,
      telegram: results.telegram.success,
      sentToGroups: results.whatsapp.sentTo || 1,
    });

    // Determine response message
    const responseMessage = telegramOnly
      ? `Text message sent to Telegram ${delivery.mode} group only`
      : 'Text message sent to Telegram VIP group and WhatsApp';

    res.status(200).json({
      success: true,
      message: responseMessage,
      gonderim: delivery.mode,
      chartIncluded: !!chartImage,
      results: {
        whatsapp: results.whatsapp.success,
        telegram: results.telegram.success,
        sentToGroups: results.whatsapp.sentTo || results.whatsapp.total || 1
      },
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    log('error', 'Error processing text webhook', {
      error: error.message,
      stack: error.stack
    });

    res.status(500).json({
      error: 'Internal server error',
      message: 'Failed to process text message'
    });
  }
}

// Serve chart images
app.get('/charts/:filename', (req, res) => {
  const filename = req.params.filename;
  const filePath = path.join(CHARTS_DIR, filename);

  // Security: prevent directory traversal
  if (!path.normalize(filePath).startsWith(path.normalize(CHARTS_DIR))) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  if (fs.existsSync(filePath)) {
    res.sendFile(filePath);
  } else {
    res.status(404).json({ error: 'Chart not found' });
  }
});

// Helper function to save chart image and return URL
async function saveChartImage(chartBuffer, symbol) {
  try {
    if (!chartBuffer || !chartBuffer.buffer) {
      return null;
    }

    // Generate unique filename
    const timestamp = Date.now();
    const safeSymbol = symbol.replace(/[^a-zA-Z0-9]/g, '_');
    const extension = chartBuffer.contentType === 'image/png' ? 'png' : 'jpg';
    const filename = `${safeSymbol}_${timestamp}.${extension}`;
    const filePath = path.join(CHARTS_DIR, filename);

    // Write buffer to file
    fs.writeFileSync(filePath, chartBuffer.buffer);
    log('info', 'Chart image saved', { filename, path: filePath });

    // Generate public URL
    const imageUrl = `http://46.225.167.233/charts/${filename}`;

    return imageUrl;
  } catch (error) {
    log('error', 'Failed to save chart image', { error: error.message });
    return null;
  }
}

// Health check endpoint
app.get('/health', (req, res) => {
  res.json({
    status: 'healthy',
    timestamp: new Date().toISOString(),
    service: 'TradingView Webhook Server',
    services: {
      whatsapp: whatsappService.validateConfiguration(),
      whatsappConnection: whatsappService.getStatus().status,
      telegram: telegramService.validateConfiguration(),
      chart: chartService.validateConfiguration()
    }
  });
});

// Main webhook endpoint for TradingView signals
app.post('/webhook', async (req, res) => {
  try {
    log('info', 'Received webhook payload', req.body);

    // NC PIVOT MATRIX report format (time = "1D + 1H + 4H")
    if (isReportPayload(req.body)) {
      return await handleReportMessage(req, res);
    }

    // Check if this is a simple text message format
    if (req.body.msg) {
      return await handleTextMessage(req, res);
    }

    const delivery = resolveDelivery(req.body);
    const telegramOnly = !delivery.sendWhatsApp;

    // Validate required fields for trading signal format
    // We make title optional and action/symbol/price more flexible
    let { title, action, symbol, price } = req.body;

    // If title is missing, try a few fallbacks or find ANY reasonable string field
    if (!title) {
      const technicalKeys = ['action', 'symbol', 'price', 'msg', 'subject', 'header', 'ticker', 'side', 'order', 'close', 'entry', 'time', 'test', 'private', 'gonderim', 'gönderim', 'phonenumber', 'phonenumbers', 'groupid', 'groupids'];
      const potentialTitleKey = Object.keys(req.body).find(key =>
        !technicalKeys.includes(key.toLowerCase()) &&
        typeof req.body[key] === 'string' &&
        req.body[key].length > 0 &&
        req.body[key].length < 100
      );

      title = req.body[potentialTitleKey] || req.body.msg || req.body.subject || req.body.header || (symbol || req.body.ticker) || "Yeni İşlem Önerisi";
      log('info', 'Title missing in payload, using fallback', { title, source: potentialTitleKey || 'default' });
    }

    if (!action) action = req.body.signal || req.body.side || req.body.order || '';
    if (!symbol) symbol = req.body.ticker || '';
    if (!price) price = req.body.close || req.body.entry || '';

    if (!action || !symbol || !price) {
      log('warn', 'Invalid webhook payload - missing required fields', req.body);
      return res.status(400).json({
        error: 'Missing required fields: action, symbol, price (or use msg + symbol for text format)'
      });
    }

    // Validate action
    if (!['BUY', 'SELL'].includes(action.toUpperCase())) {
      log('warn', 'Invalid action in webhook payload', { action });
      return res.status(400).json({
        error: 'Action must be either BUY or SELL'
      });
    }

    // Prepare signal data - include all properties from request body
    const signalData = {
      title,
      action: action.toUpperCase(),
      symbol,
      price,
      // Include all other properties from the request body
      ...Object.keys(req.body).reduce((acc, key) => {
        const lowerKey = key.toLowerCase();
        // Exclude already processed keys and common webhook fields
        if (!['title', 'action', 'symbol', 'price', 'phonenumber', 'phonenumbers', 'groupid', 'groupids', 'private', 'test', 'gonderim', 'gönderim', 'time', 'whatsapp', 'telegram', 'signal'].includes(lowerKey)) {
          acc[key] = req.body[key];
        }
        return acc;
      }, {})
    };

    // Get chart image for the symbol
    let chartImage = null;
    try {
      const formattedSymbol = chartService.formatSymbol(symbol);
      log('info', `Fetching chart for symbol: ${formattedSymbol}`);

      // Get chart image with basic options
      const chartOptions = {
        width: 800,
        height: 600,
        time: req.body.time // Pass time parameter for chart URL selection
      };

      const chartResult = await chartService.getChartImage(formattedSymbol, chartOptions);
      if (chartResult && chartResult.buffer) {
        chartImage = chartResult; // For WhatsApp (original buffer)

        log('info', 'Chart image captured successfully', {
          sessionAuth: chartService.hasSessionAuth(),
          size: chartResult.buffer.length,
          contentType: chartResult.contentType,
        });
      }
    } catch (chartError) {
      log('warn', 'Failed to generate chart image, proceeding without chart', {
        error: chartError.message,
        symbol: symbol,
        sessionAuth: chartService.hasSessionAuth()
      });
    }

    // Send message to WhatsApp group with chart image
    const results = {
      whatsapp: null,
      telegram: null
    };

    // Telegram-only targets (test / analiz)
    if (telegramOnly) {
      log('info', `"${delivery.mode}" signal detected - sending only to Telegram ${delivery.mode} group`);

      try {
        const chatId = delivery.telegramChatId;
        if (!chatId) {
          throw new Error(`${delivery.envKey} not configured in environment variables`);
        }

        await telegramService.sendFormattedMessage(signalData, chartImage, chatId);
        results.telegram = { success: true, chatId };
        log('info', `Signal sent to Telegram ${delivery.mode} group successfully`, { chatId });
      } catch (telegramError) {
        log('error', `Failed to send ${delivery.mode} signal to Telegram`, {
          error: telegramError.message
        });
        results.telegram = { success: false, error: telegramError.message };
      }

      // Extra chats for this target (analiz -> analiz channel)
      if (delivery.extraChatIds.length > 0) {
        const extra = await sendToExtraTelegramChats(delivery, signalData, chartImage);
        results.telegram.extra = extra;
        if (!results.telegram.success && extra.some(r => r.success)) {
          results.telegram.success = true;
        }
      }

      // Skip WhatsApp for Telegram-only targets
      results.whatsapp = { success: true, skipped: true, reason: `${delivery.mode} message - Telegram only` };
    } else {
      // VIP message - send to both WhatsApp and Telegram VIP group

      // Send to WhatsApp
      try {
        // Save chart image and get URL if available
        let chartImageUrl = null;
        if (chartImage) {
          chartImageUrl = await saveChartImage(chartImage, symbol);
          if (chartImageUrl) {
            log('info', 'Chart image URL generated', { url: chartImageUrl });
          }
        }

        // Check if specific phone number(s) are requested in the webhook payload
        const targetNumbers = WHATSAPP_GROUPS || WHATSAPP_GROUP_ID;

        if (targetNumbers) {
          // Use the new multi-number compatible method
          const result = await whatsappService.sendFormattedMessageToPerson(targetNumbers, signalData, chartImageUrl);

          // Handle both single and multiple number results
          if (result.total !== undefined) {
            // Multiple numbers result
            results.whatsapp = {
              success: result.success,
              total: result.total,
              succeeded: result.succeeded,
              failed: result.failed,
              numbers: result.results.map(r => ({
                phoneNumber: r.phoneNumber,
                success: r.success,
                error: r.error,
                messageId: r.messageId
              }))
            };

            log('info', 'Signal sent to WhatsApp numbers', {
              total: result.total,
              succeeded: result.succeeded,
              failed: result.failed
            });
          } else {
            // Single number result (backward compatibility)
            results.whatsapp = {
              success: result.success,
              phoneNumber: result.phoneNumber,
              messageId: result.messageId
            };

            log('info', 'Signal sent to WhatsApp number successfully', {
              phoneNumber: result.phoneNumber
            });
          }
        } else {
          throw new Error('No WhatsApp phone number configured or provided');
        }
      } catch (whatsappError) {
        log('error', 'Failed to send to WhatsApp', {
          error: whatsappError.message
        });
        results.whatsapp = { success: false, error: whatsappError.message };
      }

      // Send to Telegram VIP group
      try {
        const vipChatId = delivery.telegramChatId;
        if (!vipChatId) {
          throw new Error('TELEGRAM_VIP_CHAT_ID not configured in environment variables');
        }

        await telegramService.sendFormattedMessage(signalData, chartImage, vipChatId);
        results.telegram = { success: true, chatId: vipChatId };
        log('info', 'Signal sent to Telegram VIP group successfully', { chatId: vipChatId });
      } catch (telegramError) {
        log('error', 'Failed to send to Telegram', {
          error: telegramError.message
        });
        results.telegram = { success: false, error: telegramError.message };
      }
    }

    // Check if at least one service succeeded
    const hasSuccess = results.whatsapp?.success || results.telegram?.success;

    if (!hasSuccess) {
      throw new Error('Failed to send signal to both WhatsApp and Telegram');
    }

    log('info', 'Trading signal processed successfully', {
      symbol,
      action: signalData.action,
      price,
      chartIncluded: !!chartImage,
      gonderim: delivery.mode,
      whatsapp: results.whatsapp.success,
      telegram: results.telegram.success
    });

    // Determine response message
    const responseMessage = telegramOnly
      ? `Signal sent to Telegram ${delivery.mode} group only`
      : 'Signal sent to Telegram VIP group and WhatsApp';

    res.status(200).json({
      success: true,
      message: responseMessage,
      gonderim: delivery.mode,
      chartIncluded: !!chartImage,
      results: {
        whatsapp: results.whatsapp.success,
        telegram: results.telegram.success
      },
      timestamp: new Date().toISOString()
    });

  } catch (error) {
    log('error', 'Error processing webhook', {
      error: error.message,
      stack: error.stack
    });

    res.status(500).json({
      error: 'Internal server error',
      message: 'Failed to process trading signal'
    });
  }
});

// Error handling middleware
app.use((err, req, res, next) => {
  log('error', 'Unhandled error', {
    error: err.message,
    stack: err.stack,
    url: req.url,
    method: req.method
  });

  res.status(500).json({
    error: 'Internal server error'
  });
});

// 404 handler
app.use((req, res) => {
  log('warn', '404 - Route not found', {
    url: req.url,
    method: req.method
  });

  res.status(404).json({
    error: 'Route not found'
  });
});

// Start server
app.listen(PORT, () => {
  log('info', `Server started on port ${PORT}`);

  if (PORT === 80 || PORT === '80') {
    log('info', 'Server running on HTTP standard port 80');
    log('info', 'Available endpoints:', {
      health: `http://your-server-ip/health`,
      webhook: `http://your-server-ip/webhook`
    });
    log('info', 'Note: Port 80 requires sudo privileges. Run with: sudo node main.js');
  } else {
    log('info', 'Available endpoints:', {
      health: `http://localhost:${PORT}/health`,
      webhook: `http://localhost:${PORT}/webhook`
    });
  }

  // Validate service configurations
  const whatsappValid = whatsappService.validateConfiguration();
  const telegramValid = telegramService.validateConfiguration();
  const chartValid = chartService.validateConfiguration();

  const servicesStatus = {
    whatsapp: whatsappValid,
    telegram: telegramValid,
    chart: chartValid
  };

  log('info', 'Service configuration status', servicesStatus);

  // Pre-launch browser for chart service if configured
  if (chartValid) {
    log('info', 'Pre-launching browser for chart service...');
    chartService.getBrowser().then(() => {
      log('info', 'Browser pre-launched successfully and ready for chart requests');
    }).catch((error) => {
      log('error', 'Failed to pre-launch browser', { error: error.message });
    });
  }

  if (whatsappValid && telegramValid && chartValid) {
    log('info', 'All services configured and ready');
  } else if (whatsappValid && telegramValid) {
    log('info', 'WhatsApp and Telegram services ready, chart service disabled');
  } else if (whatsappValid || telegramValid) {
    log('warn', 'Some services not properly configured', servicesStatus);
  } else {
    log('error', 'No messaging services properly configured');
  }

  // Setup news checker cron job (every 2 hours; volume capped in newsChecker)
  if (telegramValid) {
    log('info', 'Setting up news checker cron job (every 2 hours)');

    // Run immediately on startup - wait a bit for MongoDB to be fully ready
    setTimeout(async () => {
      log('info', 'Running initial news check on server startup...');
      try {
        const result = await newsChecker.checkAndSendNewNews();
        if (result.success) {
          log('info', 'Initial news check completed', {
            newNewsCount: result.newNewsCount,
            totalChecked: result.totalChecked
          });
        } else {
          log('error', 'Initial news check failed', { error: result.error });
        }
      } catch (error) {
        log('error', 'Error in initial news check', {
          error: error.message,
          stack: error.stack
        });
      }
    }, 2000); // Wait 2 seconds for MongoDB connection to stabilize

    // Schedule cron job to run every 2 hours (12 runs/day, spread out)
    cron.schedule('0 */2 * * *', async () => {
      log('info', 'Running scheduled news check...');
      try {
        const result = await newsChecker.checkAndSendNewNews();
        if (result.success) {
          log('info', 'Scheduled news check completed', {
            newNewsCount: result.newNewsCount,
            totalChecked: result.totalChecked
          });
        } else {
          log('error', 'Scheduled news check failed', { error: result.error });
        }
      } catch (error) {
        log('error', 'Error in scheduled news check', {
          error: error.message,
          stack: error.stack
        });
      }
    });

    log('info', 'News checker cron job scheduled successfully (runs every 2 hours)');
  } else {
    log('warn', 'News checker cron job not started - Telegram service not configured');
  }
});

// Graceful shutdown
async function gracefulShutdown(signal) {
  log('info', `${signal} received, shutting down gracefully`);

  // Close browser instance to free resources
  try {
    await chartService.closeBrowser();
  } catch (error) {
    log('error', 'Error during browser cleanup', { error: error.message });
  }

  // Close WhatsApp socket (session stays saved in wa-auth/)
  try {
    await require('./services/whatsappClient').close();
  } catch (error) {
    log('error', 'Error closing WhatsApp connection', { error: error.message });
  }

  // Close MongoDB connection
  if (mongoose.connection.readyState === 1) {
    try {
      await mongoose.connection.close();
      log('info', 'MongoDB connection closed');
    } catch (error) {
      log('error', 'Error closing MongoDB connection', { error: error.message });
    }
  }

  process.exit(0);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));