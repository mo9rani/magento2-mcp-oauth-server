const crypto = require('crypto');

/**
 * Generate OAuth 1.0a signature for Magento API requests
 *
 * @param {Object} config - OAuth configuration
 * @param {string} config.consumerKey - Consumer key
 * @param {string} config.consumerSecret - Consumer secret
 * @param {string} config.accessToken - Access token
 * @param {string} config.accessTokenSecret - Access token secret
 * @param {string} method - HTTP method (GET, POST, etc.)
 * @param {string} url - Full URL of the request
 * @param {Object} params - Additional parameters
 * @returns {string} Authorization header value
 */
function generateMagentoAuthHeader(config, method, url, params = {}) {
  const oauth = {
    oauth_consumer_key: config.consumerKey,
    oauth_nonce: generateNonce(),
    oauth_signature_method: 'HMAC-SHA256',
    oauth_timestamp: Math.floor(Date.now() / 1000).toString(),
    oauth_token: config.accessToken,
    oauth_version: '1.0'
  };

  // Combine OAuth parameters with request parameters
  const allParams = { ...oauth, ...params };

  // Generate signature
  const signature = generateSignature(
    method,
    url,
    allParams,
    config.consumerSecret,
    config.accessTokenSecret
  );

  oauth.oauth_signature = signature;

  // Build Authorization header
  const authHeader = 'OAuth ' + Object.keys(oauth)
    .sort()
    .map(key => `${encodeURIComponent(key)}="${encodeURIComponent(oauth[key])}"`)
    .join(', ');

  return authHeader;
}

/**
 * Generate OAuth signature
 */
function generateSignature(method, url, params, consumerSecret, tokenSecret) {
  // 1. Sort parameters
  const sortedParams = Object.keys(params)
    .sort()
    .map(key => `${encodeURIComponent(key)}=${encodeURIComponent(params[key])}`)
    .join('&');

  // 2. Build base string
  const baseString = [
    method.toUpperCase(),
    encodeURIComponent(url),
    encodeURIComponent(sortedParams)
  ].join('&');

  // 3. Build signing key
  const signingKey = `${encodeURIComponent(consumerSecret)}&${encodeURIComponent(tokenSecret)}`;

  // 4. Generate signature
  const signature = crypto
    .createHmac('sha256', signingKey)
    .update(baseString)
    .digest('base64');

  return signature;
}

/**
 * Generate random nonce
 */
function generateNonce() {
  return crypto.randomBytes(16).toString('hex');
}

module.exports = {
  generateMagentoAuthHeader
};
