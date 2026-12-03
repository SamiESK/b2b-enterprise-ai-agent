'use strict';


const FEATURES = Object.freeze(['meetings', 'quickDot', 'voice', 'dailyBrief']);
const OFF_IN_COMPANY_APPS = Object.freeze(['meetings', 'quickDot']);

const MEETING_ENGINE_RESOURCES = Object.freeze(['whisper-transcriber', 'whisper-models', 'mac-transcriber']);

const _brandSaysEnterprise = () => { try { return require('./brand').isEnterprise(); } catch { return false; } };
let _isEnterprise = _brandSaysEnterprise;

function serverOff() {
  try { return require('./serverFeatures').offList(); } catch { return []; }
}

function offIn(enterprise) { return enterprise ? [...OFF_IN_COMPANY_APPS, ...serverOff()] : []; }

function off() { return offIn(_isEnterprise()); }

function has(feature) {
  if (!FEATURES.includes(feature)) throw new Error(`companyFeatures: no feature named ${feature}`);
  return !off().includes(feature);
}

function meetingsIpc() {
  return has('meetings') ? require('../ipc/meeting') : require('../ipc/meetingOff');
}

function _setEnterpriseForTests(fn) { _isEnterprise = typeof fn === 'function' ? fn : _brandSaysEnterprise; }

module.exports = { FEATURES, OFF_IN_COMPANY_APPS, MEETING_ENGINE_RESOURCES, serverOff, offIn, off, has, meetingsIpc, _setEnterpriseForTests };
