"use strict";
const crypto = require("node:crypto");

// A tiny signed-cookie session: the cookie holds "<accountId>.<hmac>".

function sign(value, secret) {
  return crypto.createHmac("sha256", secret).update(value).digest("base64url");
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function encodeSession(accountId, secret) {
  return `${accountId}.${sign(`session:${accountId}`, secret)}`;
}

function decodeSession(cookieValue, secret) {
  if (!cookieValue) return null;
  const dot = cookieValue.lastIndexOf(".");
  if (dot < 1) return null;
  const accountId = cookieValue.slice(0, dot);
  return safeEqual(cookieValue.slice(dot + 1), sign(`session:${accountId}`, secret)) ? accountId : null;
}

function csrfToken(accountId, secret) {
  return sign(`csrf:${accountId}`, secret);
}

function checkCsrf(accountId, token, secret) {
  return Boolean(token) && safeEqual(token, csrfToken(accountId, secret));
}

function parseCookies(header) {
  const out = {};
  String(header || "").split(";").forEach(part => {
    const eq = part.indexOf("=");
    if (eq > 0) out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  });
  return out;
}

function cookie(name, value, { secure, maxAge }) {
  const parts = [`${name}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Lax"];
  if (secure) parts.push("Secure");
  if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`);
  return parts.join("; ");
}

function randomToken(bytes = 24) {
  return crypto.randomBytes(bytes).toString("base64url");
}

module.exports = { encodeSession, decodeSession, csrfToken, checkCsrf, parseCookies, cookie, randomToken };
