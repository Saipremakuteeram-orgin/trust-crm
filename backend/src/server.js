require('module-alias/register');
require('dotenv').config();

const http = require('http');
const express = require('express');
const cors = require('cors');
const compression = require('compression');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { requireAuth, requireRole } = require('./middlewares/auth');
const { proxyHandler, attachWebSocket } = require('./routes/whatsappProxy');

const app = express();

// Render (and most PaaS providers) terminate TLS at a single trusted proxy.
// Without this, every request appears to come from the proxy IP, which makes
// the per-client rate limiters below either shared or ineffective.
app.set('trust proxy', 1);

const CORS_ORIGINS = (process.env.CORS_ORIGINS || 'https://crmsaidharmasamrakshanapremakuteeram.dpdns.org,https://crm.saidharmasamrakshanapremakuteeram.qzz.io,https://trust-crm.vercel.app').split(',').map((s) => s.trim());

// Allow configured origins and localhost dev origins only.
// Reflecting arbitrary HTTPS origins with credentials: true is a risk; pin to known origins.
function isAllowedOrigin(origin) {
  if (!origin) return true; // server-to-server / non-browser
  if (CORS_ORIGINS.includes(origin)) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return true;
  return false;
}

app.use(compression({ level: 6, threshold: 1024 }));
app.use(helmet({
  contentSecurityPolicy: false,
  frameguard: false,
  crossOriginOpenerPolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: false,
}));
app.use(cors({
  origin: (origin, cb) => cb(null, isAllowedOrigin(origin) ? origin : false),
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Operations-Trust-Id', 'X-Trust-Id'],
}));
app.use(express.json({
  limit: '1mb',
  // Preserve the exact request bytes for webhook signature verification.
  verify: (req, _res, buf) => {
    if (req.originalUrl && req.originalUrl.startsWith('/api/mail/webhook')) {
      req.rawBody = buf;
    }
  },
}));

const globalLimiter = rateLimit({ windowMs: 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false, message: { success: false, message: 'Too many requests, please try again later' } });
app.use('/api', globalLimiter);

const sensitiveLimiter = rateLimit({ windowMs: 60 * 1000, max: 20, standardHeaders: true, legacyHeaders: false, message: { success: false, message: 'Rate limit exceeded for this action' } });

app.use('/api/transactions', require('./routes/transactions'));
app.use('/api/contacts', require('./routes/contacts'));
app.use('/api/groups', require('./routes/groups'));
app.use('/api/dashboard', require('./routes/dashboard'));
app.use('/api/analytics', requireAuth, require('./routes/analytics'));
app.use('/api/categories', require('./routes/categories'));
app.use('/api/accounts', require('./routes/accounts'));
app.use('/api/trustees', require('./routes/trustees'));
app.use('/api', require('./routes/trustees'));
app.use('/api/compliance', require('./routes/compliance'));
app.use('/api/receipts', require('./routes/receipts'));
app.use('/api/bank-reconciliation', require('./routes/bankReconciliation'));
app.use('/api', require('./routes/bankReconciliation'));
app.use('/api/journal-entries', require('./routes/journalEntries'));
app.use('/api/users', sensitiveLimiter, require('./routes/users'));
app.use('/api/logs', require('./routes/logs'));
app.use('/api/exports', require('./routes/exports'));
app.use('/api/drive', require('./routes/drive'));
app.use('/api/backup', sensitiveLimiter, require('./routes/backup'));
app.use('/api/file-send', sensitiveLimiter, require('./routes/fileSend'));
app.use('/api/mail', sensitiveLimiter, require('./routes/mail'));
app.use('/api/reports', require('./routes/reports'));
app.use('/api/scheduled-reports', require('./routes/scheduledReports'));
app.use('/api/profile', require('./routes/profile'));
app.use('/api/recurring-transactions', require('./routes/recurringTransactions'));
app.use('/api/functions', require('./routes/functions'));
app.use('/api/expense-scans', require('./routes/expenseScans'));
app.use('/api/whatsapp', require('./routes/whatsapp'));
app.use('/api/events', require('./routes/events'));
app.use('/api/notifications', require('./routes/notifications'));
app.use('/api/campaigns', require('./routes/campaigns'));
app.use('/api/volunteers', require('./routes/volunteers'));
app.use('/api/assets', require('./routes/assets'));
app.use('/api/search', require('./routes/search'));

// Additive Operations trust surface. The router returns 404 while its feature
// flag is disabled and does not change any existing API route.
app.use('/api/v2/operations/trusts', require('./routes/operationsTrusts'));
app.use('/api/v2/operations/approvals', require('./routes/operationsApprovals'));
app.use('/api/v2/operations/donations', require('./routes/operationsDonations'));
app.use('/api/v2/operations/funds', require('./routes/operationsFunds'));
app.use('/api/v2/operations/invoices', require('./routes/operationsInvoices'));
app.use('/api/v2/operations/payroll', require('./routes/operationsPayroll'));
app.use('/api/v2/operations/reports', require('./routes/operationsReports'));

const operationsAuditRoutes = require('./routes/operationsAudit');
app.use('/api/v2/operations/audit', operationsAuditRoutes);
app.use('/api/v2/operations/automation/events', operationsAuditRoutes.createOperationsAutomationRouter());

// Website -> CRM bridge: when a new event is created on the trust website,
// auto-create a budget Function here so its expenses can be tracked.
app.use('/api/webhooks', require('./routes/webhookWebsiteEvent'));
// Website -> CRM bridge: when a donation is captured on the website, record it
// as a digital-credit (income) transaction in the CRM ledger.
app.use('/api/webhooks', require('./routes/webhookWebsiteDonation'));
// Website -> CRM bridge: when a devotee registers/signs up, save a CRM contact.
app.use('/api/webhooks', require('./routes/webhookWebsiteContact'));

// WhatsApp Web reverse proxy — serves web.whatsapp.com from our own origin
// so it can be embedded in an iframe (strips WhatsApp's frame-ancestors CSP).
// PROTECTED: require auth + admin role to prevent unauthenticated session hijack.
app.use('/wa', requireAuth, requireRole('admin'), proxyHandler);

app.post('/api/reports/monthly/send-now', requireAuth, sensitiveLimiter, requireRole('admin', 'accountant'), async (req, res) => {
  const { generateAndSendMonthlyReport } = require('./cron/monthlyReport');
  const { logActivity } = require('./lib/logger');
  await generateAndSendMonthlyReport();
  logActivity({ userId: req.user.id, userEmail: req.user.email, action: 'send_now', entity: 'scheduled_report', details: { name: 'Monthly Report (manual)', source: 'manual' }, ipAddress: req.ip });
  res.json({ success: true, message: 'Monthly report sent' });
});

app.get('/health', (req, res) => {
  let whatsappSecret = { initialized: false, source: null };
  try {
    whatsappSecret = require('./lib/whatsappCrypto').getEncryptionStatus();
  } catch (err) {
    console.error('[health] WhatsApp secret status unavailable:', err.message);
  }

  res.json({
    status: 'ok',
    commit: process.env.RENDER_GIT_COMMIT || process.env.APP_COMMIT || 'unknown',
    expense_scan_route: true,
    whatsapp_secret: whatsappSecret,
  });
});

const PORT = process.env.PORT || 8888;
const server = app.listen(PORT, '0.0.0.0', () => console.log(`Express running → On PORT : ${PORT}`));
attachWebSocket(server);

const { startMonthlyReportCron } = require('./cron/monthlyReport');
startMonthlyReportCron();

const { startDailyBackupCron } = require('./cron/dailyBackup');
startDailyBackupCron();

const { startBackupHealthCheckCron } = require('./cron/backupHealthCheck');
startBackupHealthCheckCron();

const { startScheduledReportsCron } = require('./cron/scheduledReports');
startScheduledReportsCron();

const { startRecurringTransactionsCron } = require('./cron/recurringTransactions');
startRecurringTransactionsCron();

const { startOperationsAutomationMonitor } = require('./cron/operationsAutomation');
const { startComplianceAlertsCron } = require('./cron/complianceAlerts');
startOperationsAutomationMonitor();
startComplianceAlertsCron();

process.on('unhandledRejection',(err)=>{console.error('[unhandledRejection]',err.message||err);});
process.on('uncaughtException',(err)=>{console.error('[uncaughtException]',err.message||err);});

const { manager } = require('./services/whatsapp/sessionManager');
manager.restoreSessions().catch(err => console.error('[startup] restoreSessions failed:', err.message));

// --- Keep-alive: prevent Render free tier from sleeping the service ---
const KEEP_ALIVE_INTERVAL = 10 * 60 * 1000; // 10 minutes
setInterval(() => {
  const req = http.request(`http://localhost:${PORT}/health`, { method: 'GET', timeout: 5000 }, (res) => {
    if (res.statusCode === 200) {
      console.log(`[keep-alive] Ping successful (${new Date().toISOString()})`);
    }
  });
  req.on('error', (err) => console.error('[keep-alive] Ping failed:', err.message));
  req.on('timeout', () => { req.destroy(); console.error('[keep-alive] Ping timed out'); });
  req.end();
}, KEEP_ALIVE_INTERVAL);
console.log(`Keep-alive self-ping enabled (every ${KEEP_ALIVE_INTERVAL / 1000}s)`);

// --- Startup backup verification: recover a missed daily backup ---
(async () => {
  try {
    const { getBackupStatusToday, runDailyBackup } = require('./services/backup');
    const logs = await getBackupStatusToday();
    const todaySuccess = logs?.some((l) => l.status === 'success');
    const istHour = Number(
      new Intl.DateTimeFormat('en-US', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        hourCycle: 'h23',
      }).format(new Date())
    );

    if (todaySuccess) {
      console.log(`✅ Startup check: Today's backup confirmed.`);
    } else if (istHour >= 7) {
      // Render free instances sleep through the 06:00 cron; a wake-up after the
      // scheduled slot should still produce today's backup.
      console.warn('⚠️  STARTUP WARNING: No successful backup found for today — running recovery backup in 2 minutes.');
      setTimeout(() => {
        runDailyBackup('startup_recovery').catch((err) =>
          console.error('[startup] Recovery backup failed:', err.message)
        );
      }, 2 * 60 * 1000);
    } else {
      console.log(`Startup check: no backup yet today (before 07:00 IST); the 06:00/18:00 cron will handle it.`);
    }
  } catch (err) {
    console.error('[startup] Backup verification failed:', err.message);
  }
})();
