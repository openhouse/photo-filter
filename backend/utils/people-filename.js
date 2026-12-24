import path from "node:path";
import { buildExportedFilename } from "./exported-filename.js";

export function normalizeLookupFilename(rawInput) {
  const str = String(rawInput ?? "");

  const trimmed = str.trim();

  if (!trimmed) {
    return { error: "missing" };
  }
  if (/[\\/]/.test(trimmed) || path.basename(trimmed) !== trimmed) {
    return { error: "invalid" };
  }
  const candidate = path.basename(trimmed).normalize("NFC");

  if (!candidate || /[\u0000-\u001F\u007F]/.test(candidate)) {
    return { error: "invalid" };
  }
  const lookupKey = toLookupKey(candidate);

  if (!lookupKey) {
    return { error: "invalid" };
  }

  return { filename: candidate, lookupKey };
}

export function resolvePhotoBasename(photo) {
  const candidate = getPhotoFilenameCandidate(photo);
  if (!candidate) return null;
  const sanitized = sanitizeMetadataFilename(candidate);
  if (!sanitized) return null;
  const key = toLookupKey(sanitized);
  if (!key) return null;
  return { filename: sanitized, key };
}

function getPhotoFilenameCandidate(photo) {
  if (!photo) return null;
  const explicitExportCandidates = [
    photo.file_basename,
    photo.fileBasename,
    photo.file_base_name,
    photo.fileBaseName,
    photo.exported_filename,
    photo.exportedFilename,
    photo.export_filename,
    photo.exportFilename,
  ];
  for (const value of explicitExportCandidates) {
    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }

  const generated = buildExportedFilename(photo);
  if (generated) return generated;

  const genericCandidates = [
    photo.filename,
    photo.fileName,
    photo.basename,
    photo.base_name,
    photo.baseName,
    photo.name,
    photo.asset_filename,
    photo.assetFilename,
  ];
  for (const value of genericCandidates) {
    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }
  return null;
}

function sanitizeMetadataFilename(value) {
  if (!value) return null;
  const asString = value.toString().trim();
  if (!asString) return null;
  const basename = path.basename(asString);
  if (!basename) return null;
  const normalized = basename.normalize("NFC");
  if (!normalized || /[\u0000-\u001F\u007F]/.test(normalized)) {
    return null;
  }
  return normalized;
}

export function extractPersons(photo) {
  const names = [
    ...(Array.isArray(photo.persons) ? photo.persons : []),
    ...(Array.isArray(photo.persons_full) ? photo.persons_full : []),
    ...(Array.isArray(photo.face_names) ? photo.face_names : []),
    ...(Array.isArray(photo.faceInfo) ? photo.faceInfo : [])
      .map((info) => info?.name)
      .filter(Boolean),
  ]
    .filter(Boolean)
    .map((value) => value.toString());

  const unique = Array.from(new Set(names));
  unique.sort((a, b) => a.localeCompare(b));
  return unique;
}

function toLookupKey(value) {
  if (!value) return null;
  const asString = value.toString();
  if (!asString) return null;
  const trimmed = asString.trim();
  if (!trimmed) return null;
  const dotIndex = trimmed.lastIndexOf(".");
  const withoutExtension = dotIndex > 0 ? trimmed.slice(0, dotIndex) : trimmed;
  const normalized = withoutExtension.normalize("NFC").toLowerCase();
  return normalized || null;
}

function extractOriginalChunkFromExported(filename) {
  if (!filename) return null;
  const base = path.basename(filename);
  const dashIndex = base.indexOf("-");
  if (dashIndex === -1) return null;
  const chunk = base.slice(dashIndex + 1);
  return chunk || null;
}

export function getOriginalFilenameCandidate(photo) {
  if (!photo) return null;

  const candidates = [
    photo.original_filename,
    photo.originalFilename,
    photo.original_name,
    photo.originalName,
    photo.asset_filename,
    photo.assetFilename,
    photo.filename,
    photo.fileName,
    photo.name,
  ];
  for (const value of candidates) {
    if (typeof value === "string" && value.trim()) {
      return value;
    }
  }
  return null;
}

export function normalizeOriginalName(value) {
  if (!value) return null;
  const sanitized = sanitizeMetadataFilename(value);
  if (!sanitized) return null;
  const normalized = sanitized.toLowerCase();
  const key = toLookupKey(sanitized);
  if (!key) return null;
  return { filename: sanitized, normalized, key };
}

export function createOriginalLookup(filename) {
  const chunk = extractOriginalChunkFromExported(filename);
  if (!chunk) {
    return null;
  }
  return normalizeOriginalName(chunk);
}
