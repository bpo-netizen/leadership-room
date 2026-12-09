'use strict';
/* Ticket helpers: the ticket link and the QR code that encodes it. */
const QRCode = require('qrcode');

const CODE_RE = /^[0-9a-f]{32}$/;                       // matches the database's ticket_code format
const CONFIRMED = ['paid', 'free', 'complimentary'];

const ticketUrl = (siteUrl, code) => String(siteUrl || '').replace(/\/+$/, '') + '/ticket.html?t=' + code;

// A PNG of the QR code. Error-correction "M" survives a smudged screen or a slightly torn printout.
const qrPng = (text) => QRCode.toBuffer(text, { type: 'png', errorCorrectionLevel: 'M', margin: 2, width: 560, color: { dark: '#080b32', light: '#ffffff' } });

module.exports = { CODE_RE, CONFIRMED, ticketUrl, qrPng };
