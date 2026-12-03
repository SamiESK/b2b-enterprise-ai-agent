'use strict';

const THIN_TEXT_CHARS = 200;

const _NOT_CONTENT = new Set(['type', 'filename', 'title', 'heading', 'caption', 'image', 'name', 'headers']);

function _len(v) {
  if (v == null) return 0;
  if (typeof v === 'string') return v.trim().length;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v).length;
  if (Array.isArray(v)) return v.reduce((n, x) => n + _len(x), 0);
  if (typeof v === 'object') {
    return Object.entries(v).reduce((n, [k, x]) => (_NOT_CONTENT.has(k) ? n : n + _len(x)), 0);
  }
  return 0;
}

function specWantsImages(spec) {
  if (!spec || typeof spec !== 'object') return false;
  if (spec.image != null) return true;
  return ['sections', 'slides'].some((k) => Array.isArray(spec[k]) && spec[k].some((s) => s && s.image != null));
}

function contentSize(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return 0;
  const slideTitles = Array.isArray(spec.slides) ? spec.slides.reduce((n, s) => n + (s && typeof s === 'object' ? _len(s.title) : 0), 0) : 0;
  return _len(spec) + slideTitles;
}

function emptyFileReason(spec, imageCount = 0) {
  const images = Number(imageCount) || 0;
  const size = contentSize(spec);
  if (specWantsImages(spec) && images === 0 && size < THIN_TEXT_CHARS) return 'no_images';
  if (size === 0 && images === 0) return 'no_content';
  return null;
}

const _LATER = /\b(?:i\s*(?:will|'ll|am going to|'m going to)|we\s*(?:will|'ll)|going to|about to)\b[^.?!\n]{0,40}\b(?:provide|send|share|attach|upload|give|paste|add)\b/i;
const _LATER_2 = /\b(?:images?|photos?|pictures?|files?|documents?|content|details|data|text)\b[^.?!\n]{0,30}\b(?:i\s*(?:will|'ll)|that i\s*(?:will|'ll))\b[^.?!\n]{0,20}\b(?:provide|send|share|attach|upload|give|paste)\b/i;

function contentComesLater(command) {
  const c = String(command || '');
  return _LATER.test(c) || _LATER_2.test(c);
}

function noteFor(reason) {
  if (reason === 'no_images') {
    return 'I did not create the file: the images for it are not available in this conversation. Attach them again and I will build it.';
  }
  if (reason === 'no_content') {
    return 'I did not create the file because there is nothing to put in it yet. Send the content and I will build it.';
  }
  return '';
}

module.exports = { THIN_TEXT_CHARS, specWantsImages, contentSize, emptyFileReason, contentComesLater, noteFor };
