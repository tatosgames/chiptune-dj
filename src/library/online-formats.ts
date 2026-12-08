/** Formats for which the Worker can issue a ticket and validate a single downloaded file. */
export const ONLINE_AUDIO_EXTENSIONS = new Set([
  'MID', 'MIDI', 'RMI', 'MOD', 'XM', 'S3M', 'IT',
  'NSF', 'NSFE', 'SPC', 'GBS', 'VGM', 'VGZ', 'AY', 'HES', 'KSS', 'SAP', 'USF', 'GSF', 'SID',
  'MINIUSF', 'MINIGSF', 'MDX', 'V2M',
]);

/** Files a track loads from its own folder: PSF libraries named by its `_lib` tags, the PDX bank an MDX song names. */
export const ONLINE_COMPANION_EXTENSIONS = new Set(['USFLIB', 'GSFLIB', 'PDX']);
