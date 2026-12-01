/** electron-builder's afterSign entry: the Windows half of widevine-vmp.cjs (a hook file exports one function). */
module.exports = require('./widevine-vmp.cjs').afterSign;
