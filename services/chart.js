const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');

// Logging utility
const log = (level, message, data = null) => {
  const timestamp = new Date().toISOString();
  console.log(`[${timestamp}] CHART ${level.toUpperCase()}: ${message}`);
  if (data) {
    console.log(JSON.stringify(data, null, 2));
  }
};

// Chart image service using Puppeteer to capture TradingView charts
class ChartService {
  constructor() {
    this.tradingViewSessionId = process.env.TRADINGVIEW_SESSION_ID;
    this.tradingViewSessionIdSign = process.env.TRADINGVIEW_SESSION_ID_SIGN;
    this.browser = null;
    this.browserLaunchPromise = null;
    this.isShuttingDown = false;
    this.requestQueue = [];
    this.processingCount = 0;
    this.maxConcurrentRequests = 3; // Maximum concurrent chart requests
    this.navigationTimeout = 60000; // 60 seconds timeout
  }

  // Get or create browser instance (reused across requests)
  async getBrowser() {
    // If browser is already launched and connected, return it
    if (this.browser && this.browser.isConnected()) {
      return this.browser;
    }

    // If browser is launching, wait for it
    if (this.browserLaunchPromise) {
      return this.browserLaunchPromise;
    }

    // Launch new browser
    this.browserLaunchPromise = this.launchBrowser();
    
    try {
      this.browser = await this.browserLaunchPromise;
      this.browserLaunchPromise = null;
      return this.browser;
    } catch (error) {
      this.browserLaunchPromise = null;
      throw error;
    }
  }

  // Launch browser with optimized settings
  async launchBrowser() {
    log('info', 'Launching new browser instance (reused for all chart requests)');
    
    const browser = await puppeteer.launch({
      headless: true,
      defaultViewport: {
        width: 1340, 
        height: 900 
      },
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage', // Overcome limited resource problems
        '--disable-accelerated-2d-canvas',
        '--disable-gpu', // Disable GPU hardware acceleration
        '--no-first-run',
        '--no-zygote'
        // Removed --single-process to allow better parallel processing
      ]
    });

    // Handle browser disconnection
    browser.on('disconnected', () => {
      log('warn', 'Browser disconnected, will relaunch on next request');
      this.browser = null;
      this.browserLaunchPromise = null;
    });

    log('info', 'Browser launched successfully and ready for requests');
    return browser;
  }

  async getChartImage(symbol, options = {}) {
    // Wait if we're at max concurrent requests
    while (this.processingCount >= this.maxConcurrentRequests) {
      log('info', `Waiting for available slot. Current processing: ${this.processingCount}/${this.maxConcurrentRequests}`);
      await new Promise(resolve => setTimeout(resolve, 500));
    }

    this.processingCount++;
    let page = null;
    
    try {
      if (!this.tradingViewSessionId || !this.tradingViewSessionIdSign) {
        log('warn', 'TradingView session credentials not configured, skipping chart image');
        return null;
      }

      if (this.isShuttingDown) {
        log('warn', 'Service is shutting down, skipping chart request');
        return null;
      }

      log('info', `Fetching chart image for ${symbol} using Puppeteer (${this.processingCount}/${this.maxConcurrentRequests} active)`);

      // Format symbol for TradingView URL
      const formattedSymbol = this.formatSymbol(symbol);
      
      // Get base chart URL based on time parameter
      const baseChartUrl = this.getChartUrlByTime(options.time);
      
      // Build TradingView chart URL (interval overrides the saved layout's timeframe, e.g. time=7m)
      const interval = this.parseInterval(options.time);
      const chartUrl = `${baseChartUrl}?symbol=${encodeURIComponent(formattedSymbol)}` +
        (interval ? `&interval=${encodeURIComponent(interval)}` : '');
      
      log('info', `Using chart URL for time ${options.time || 'default'}: ${chartUrl}`);
      
      // Get or create browser instance (reused across requests)
      const browser = await this.getBrowser();
      
      // Create a new page for this request
      page = await browser.newPage();
      
      // Set longer timeout for navigation
      page.setDefaultNavigationTimeout(this.navigationTimeout);
      page.setDefaultTimeout(this.navigationTimeout);

      // Set cookies for TradingView authentication
      const cookies = [
        {
          name: 'sessionid',
          value: this.tradingViewSessionId,
          domain: '.tradingview.com',
          path: '/',
          httpOnly: true,
          secure: true
        },
        {
          name: 'sessionid_sign',
          value: this.tradingViewSessionIdSign,
          domain: '.tradingview.com',
          path: '/',
          httpOnly: true,
          secure: true
        }
      ];

      await page.setCookie(...cookies);

      // Navigate to chart with longer timeout and wait for network idle
      log('info', `Navigating to chart for ${symbol}`);
      await page.goto(chartUrl);

      // Wait for chart to load
      await new Promise(r => setTimeout(r, 4000));

      // Check for popup and close it if it appears
      try {
        const closeButton = await page.$('.closeButtonWrapper-uFIlBZ4i');
        if (closeButton) {
          log('info', `Popup detected, closing it for ${symbol}`);
          await closeButton.click();
        }
      } catch (error) {
        log('warn', `Error checking/closing popup for ${symbol}`, { error: error.message });
        // Continue even if popup handling fails
      }


      const closeWarningSelector = '#overlap-manager-root > div:nth-child(2) > div > div.wrap-VeoIyDt4 > div > div > div.modal-AIyNn2YU.radius-AIyNn2YU.dialog-VeoIyDt4.dialog-aRAWUDhF.rounded-aRAWUDhF > div > div.closeButtonWrapper-AIyNn2YU > button';
      try {
          await page.waitForSelector(closeWarningSelector, { timeout: 5000 });
          await page.click(closeWarningSelector);
          console.log('Uyarı penceresi kapatıldı.');
      } catch (e) {
          console.log('Uyarı penceresi bulunamadı veya zaman aşımına uğradı.');
      }

      const toastsContainer = "#overlap-manager-root > div";
      try {
          await page.waitForSelector(toastsContainer, { timeout: 5000 });
          await page.evaluate((selector) => {
              const toasts = document.querySelector(selector);
              if (toasts) {
                  toasts.style.display = 'none';
                  console.log('Toast mesajları gizlendi.');
              }
          }, toastsContainer);
      } catch (e) {
          console.log('Toast mesajları bulunamadı veya zaman aşımına uğradı.');
      }

      await new Promise(r => setTimeout(r, 500));
      
      log('info', `Chart loaded, dragging for ${symbol}`);
      
      // Ekranın ortasını hesapla
      const viewport = page.viewport();
      const startX = viewport.width / 3;
      const startY = viewport.height / 2;

      // Fareyi ortaya getir ve tıkla
      await page.mouse.move(startX, startY);
      await page.mouse.down();

      // Fareyi sola doğru sürükle
      await page.mouse.move(startX - 200, startY, { steps: 100 }); 
      
      // Fareyi bırak
      await page.mouse.up();

      // Small delay after drag
      await new Promise(r => setTimeout(r, 1000));

      // Take screenshot of chart area
      const selector = 'body > div.js-rootresizer__contents > div > div.layout__area--center.unselectable';
      const element = await page.$(selector);
      let screenshotBuffer;
      
      if (element) {
        screenshotBuffer = await element.screenshot({
          type: 'png'
        });
      } else {
        log('warn', 'Chart area not found, taking full page screenshot');
        screenshotBuffer = await page.screenshot({
          type: 'png',
          fullPage: false
        });
      }

      log('info', `Chart image captured successfully for ${symbol}`, {
        size: screenshotBuffer.length,
        contentType: 'image/png',
      });
      
      return {
        buffer: screenshotBuffer,
        contentType: 'image/png',
      };

    } catch (error) {
      log('error', 'Failed to fetch chart image', {
        symbol,
        error: error.message
      });
      
      // If browser connection is lost, reset it so it can be relaunched
      if (this.browser && !this.browser.isConnected()) {
        log('warn', 'Browser connection lost, will relaunch on next request');
        this.browser = null;
        this.browserLaunchPromise = null;
      }
      
      return null;
    } finally {
      // Always close the page if it was created
      if (page && !page.isClosed()) {
        try {
          await page.close();
          log('info', `Page closed for ${symbol}`);
        } catch (closeError) {
          log('warn', 'Error closing page', { error: closeError.message });
        }
      }
      this.processingCount--;
    }
  }

  // Cleanup method to close browser (call on app shutdown)
  async closeBrowser() {
    this.isShuttingDown = true;
    
    if (this.browser) {
      try {
        log('info', 'Closing browser instance');
        await this.browser.close();
        this.browser = null;
        this.browserLaunchPromise = null;
      } catch (error) {
        log('error', 'Error closing browser', { error: error.message });
      }
    }
  }

  // Get chart image buffer (primary method)
  async getChartBuffer(symbol, options = {}) {
    return this.getChartImage(symbol, options);
  }


  // Create advanced chart configuration for trading signals
  createSignalChart(symbol, signalData, options = {}) {
    const { action, price, timestamp } = signalData;
    const isLong = action.toUpperCase() === 'BUY';
    
    const signalColor = isLong ? 'rgb(34,171,148)' : 'rgb(247,82,95)';
    const signalColorRgba = isLong ? 'rgba(34,171,148,0.2)' : 'rgba(247,82,95,0.2)';

    const chartOptions = {
      interval: options.interval || '1h',
      width: options.width || 800,
      height: options.height || 600,
      theme: options.theme || 'dark',
      style: options.style || 'candle',
      studies: [
        {
          name: 'Volume',
          forceOverlay: false,
          override: {
            'Volume.color.0': 'rgba(247,82,95,0.5)',
            'Volume.color.1': 'rgba(34,171,148,0.5)'
          }
        },
        {
          name: 'Moving Average',
          input: {
            length: 20,
            source: 'close'
          },
          override: {
            'Plot.color': signalColor
          }
        },
        {
          name: 'Relative Strength Index',
          forceOverlay: false,
          input: {
            length: 14
          },
          override: {
            'Plot.color': signalColor,
            'UpperLimit.color': 'rgb(120,123,134)',
            'LowerLimit.color': 'rgb(120,123,134)',
            'Hlines Background.color': signalColorRgba
          }
        }
      ],
      drawings: [
        {
          name: 'Horizontal Line',
          input: {
            price: parseFloat(price),
            text: `${action.toUpperCase()} Signal - $${price}`
          },
          override: {
            lineColor: signalColor,
            textColor: signalColor,
            fontSize: 14,
            lineWidth: 2,
            showPrice: true
          }
        }
      ]
    };

    // Add timestamp-based vertical line if timestamp is provided
    if (timestamp) {
      chartOptions.drawings.push({
        name: 'Vertical Line',
        input: {
          datetime: timestamp,
          text: `Signal Time`
        },
        override: {
          lineColor: signalColor,
          textColor: signalColor,
          fontSize: 12,
          lineWidth: 1,
          showTime: true
        }
      });
    }

    // Merge with any additional options
    return { ...chartOptions, ...options };
  }

  // Get chart URL based on time parameter
  getChartUrlByTime(time) {
    // Saved layouts keyed by TradingView interval (minutes)
    const layoutUrlsByInterval = {
      '240': 'https://tr.tradingview.com/chart/iIUr0LOx/', // 4H
      '60': 'https://tr.tradingview.com/chart/ASXc6cgm/',  // 1H
      '15': 'https://tr.tradingview.com/chart/AC5BZQGQ/',  // 15M
      '5': 'https://tr.tradingview.com/chart/PjfjQaTt/'    // 5M
    };

    // Normalize so "1H", "1h", "60" ({{interval}}) and "60m" all pick the 1H layout
    const interval = this.parseInterval(time);
    if (interval && layoutUrlsByInterval[interval]) {
      return layoutUrlsByInterval[interval];
    }

    // Default chart URL (using 4H as default)
    return 'https://tr.tradingview.com/chart/iIUr0LOx/';
  }

  /**
   * Convert webhook "time" value to a TradingView interval string.
   * Examples: 7m -> "7", 15M -> "15", 2h -> "120", 4H -> "240",
   *           30s -> "30S", 1d -> "1D", 1w -> "1W", 1mo -> "1M"
   * Note: "m"/"M" means minutes (existing alerts use 15M/5M); use "mo" for months.
   * Returns null for empty/unrecognized values (layout's own timeframe is used).
   */
  parseInterval(time) {
    if (time === undefined || time === null) return null;
    // TradingView {{interval}} sends bare "D", "W", "M" for daily/weekly/monthly
    if (/^[DWM]$/.test(String(time).trim())) return `1${String(time).trim()}`;
    const match = String(time).trim().match(/^(\d+)\s*(s|sn|m|dk|min|h|sa|d|g|w|mo)?$/i);
    if (!match) {
      if (String(time).trim()) log('warn', `Unrecognized time value "${time}", using layout default timeframe`);
      return null;
    }

    const value = parseInt(match[1], 10);
    if (!value) return null;
    const unit = (match[2] || 'm').toLowerCase();

    switch (unit) {
      case 's': case 'sn': return `${value}S`;
      case 'm': case 'dk': case 'min': return String(value);
      case 'h': case 'sa': return String(value * 60);
      case 'd': case 'g': return `${value}D`;
      case 'w': return `${value}W`;
      case 'mo': return `${value}M`;
      default: return null;
    }
  }

  // Format symbol for TradingView (ensure proper exchange:symbol format)
  formatSymbol(symbol) {
    // If symbol already contains exchange, return as is
    if (symbol.includes(':')) {
      return symbol.toUpperCase();
    }

    // Common crypto symbols - default to Binance
    const cryptoSymbols = ['BTC', 'ETH', 'ADA', 'DOT', 'LINK', 'UNI', 'AAVE', 'SOL', 'AVAX', 'MATIC', 'ATOM', 'XRP'];
    const baseSymbol = symbol.replace(/USDT$|USD$|BUSD$|EUR$/, '');
    
    if (cryptoSymbols.some(crypto => symbol.toUpperCase().startsWith(crypto))) {
      return `BINANCE:${symbol.toUpperCase()}`;
    }

    // Stock symbols - default to NASDAQ
    if (symbol.length <= 5 && /^[A-Z]+$/.test(symbol.toUpperCase())) {
      return `NASDAQ:${symbol.toUpperCase()}`;
    }

    // Forex pairs
    if (symbol.length === 6 && /^[A-Z]{6}$/.test(symbol.toUpperCase())) {
      return `FX:${symbol.toUpperCase()}`;
    }

    // Default to BINANCE for crypto-like symbols
    return `${symbol.toUpperCase()}`;
  }

  // Validate configuration including session credentials
  validateConfiguration() {
    if (!this.tradingViewSessionId || !this.tradingViewSessionIdSign) {
      log('warn', 'TradingView session credentials not configured - chart images will be disabled');
      return false;
    }
    
    log('info', 'Chart service configuration validated successfully with TradingView session authentication');
    return true;
  }

  // Check if TradingView session is configured
  hasSessionAuth() {
    return !!(this.tradingViewSessionId && this.tradingViewSessionIdSign);
  }
}

module.exports = ChartService;