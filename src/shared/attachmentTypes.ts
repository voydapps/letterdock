// What may happen when the user opens an attachment. Pure lists and checks: main decides with them, and the
// window uses the same answer for the warning icon.
//
//  - 'open': a well-known document, picture, sound or video type that cannot run code. Opens with one click.
//  - 'ask':  everything we do not know, and types that can hide something (archives, old Office files).
//  - 'warn': a type that can run code or change Windows. Letterdock saves it, but never opens it.

import { stripInvisible } from './safety';

export type AttachmentRisk = 'open' | 'ask' | 'warn';

const words = (s: string): string[] => s.trim().split(/\s+/);

/** Types that open directly. Anything that is not here is at least a question. */
export const DIRECT_OPEN_EXTENSIONS: ReadonlySet<string> = new Set([
  ...words('jpg jpeg jpe jfif png gif bmp webp tif tiff heic heif avif'), // pictures (not svg: it can hold scripts)
  ...words('pdf txt text log csv tsv'),
  ...words('mp3 m4a aac wav ogg oga opus flac wma amr aif aiff'), // sound
  ...words('mp4 m4v mov avi mkv webm wmv mpg mpeg 3gp'), // video
  ...words('docx xlsx pptx odt ods odp'), // Office types that cannot hold macros
  ...words('ics ifb vcf eml'), // calendar, contact, email message
]);

/** Types that can run code, install something, change settings or make Windows sign in to another PC. */
export const DANGEROUS_EXTENSIONS: ReadonlySet<string> = new Set([
  // programs, installers, drivers, app packages
  ...words('exe com scr pif cpl dll ocx sys drv ax efi msi msp mst msu msix msixbundle appx appxbundle appinstaller ppkg'),
  ...words('application appref-ms manifest gadget xbap xap vsto vsix air jar jnlp class wsb'),
  // scripts
  ...words('bat cmd btm ps1 ps1xml ps2 ps2xml psc1 psc2 psd1 psm1 pssc cdxml msh msh1 msh2 mshxml msh1xml msh2xml'),
  ...words('js jse mjs cjs vb vbs vbe vbp ws wsf wsc wsh sct hta htc shb shs py pyc pyo pyw pyz pyzw rb pl php lua tcl'),
  ...words('sh bash zsh ksh csh fish ahk au3 a3x nsi action workflow command'),
  // shortcuts and files that point somewhere else
  ...words('lnk url website webloc desktop scf library-ms search-ms searchconnector-ms settingcontent-ms appcontent-ms'),
  ...words('rdp rdpx mapimail xnk'),
  // Windows settings, tools and help
  ...words('reg inf ins isp job grp msc theme themepack deskthemepack diagcab diagcfg diagpkg msrcincident printerexport'),
  ...words('webpnp prf osd plg chm hlp cnt cer crt der p7b p7c p12 pfx sst'),
  // disk images (their content loses the "from the internet" mark) and cabinet files
  ...words('iso img ima udf vhd vhdx vhdset vmdk wim swm esd cab'),
  // web pages and pictures that can hold scripts
  ...words('html htm xhtml xht shtml shtm mht mhtml svg svgz swf xsl xslt'),
  // Office types with macros, add-ins, databases, data links
  ...words('docm dotm xlsm xltm xlsb xlam xla xll xlm xlw pptm potm ppam ppa ppsm sldm wll wwl wbk'),
  ...words('ade adp accda accdb accde accdr accdt accdu mda mdb mde mdt mdw mdz maf mag mam maq mar mas mat mau mav maw mcf'),
  ...words('iqy oqy rqy dqy odc udl slk dif pub one onepkg onetoc onetoc2 ops pcd wiz crds crd'),
  // other types that Outlook blocks because they start code
  ...words('app asp aspx asx bas bgi cdb csproj fxp gms its ksh ldb mad mcf md5sum mmc msrc prg pst rgs stm tmp vsmacros vss vst vsw wll wpk'),
]);

const RANK: Record<AttachmentRisk, number> = { open: 0, ask: 1, warn: 2 };

export function worstRisk(...all: AttachmentRisk[]): AttachmentRisk {
  return all.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'open');
}

/**
 * The type Windows uses for this file name: the part after the LAST dot, in lower case and without the dot.
 * Windows ignores dots and spaces at the end of a name, so `a.exe. .` is an exe. "" = no type.
 */
export function windowsExtension(name: string): string {
  const base = stripInvisible(name).replace(/^.*[\\/]/s, '').replace(/[.\s]+$/, '');
  const dot = base.lastIndexOf('.');
  // Only A-Z: toLowerCase() would also turn a few look-alike letters (the Kelvin sign) into ours; Windows does not.
  return dot < 0 ? '' : base.slice(dot + 1).replace(/[A-Z]/g, (c) => c.toLowerCase());
}

function riskOfExtension(ext: string): AttachmentRisk {
  // A folder or shell object in disguise: `name.{20D04FE0-3AEA-1069-A2D8-08002B30309D}`.
  if (ext.startsWith('{')) return 'warn';
  if (DANGEROUS_EXTENSIONS.has(ext)) return 'warn';
  return DIRECT_OPEN_EXTENSIONS.has(ext) ? 'open' : 'ask';
}

/**
 * How careful to be with a file of this name. A name with a colon can address a hidden stream
 * (`a.txt:b.exe`): every part is looked at and the worst one counts.
 */
export function attachmentRisk(name: string): AttachmentRisk {
  return worstRisk(...name.split(':').map((part) => riskOfExtension(windowsExtension(part))));
}

/** `invoice.pdf.exe`: the harmless type that the name pretends to have ("pdf"), or null. */
export function pretendedExtension(name: string): string | null {
  const ext = windowsExtension(name);
  if (!ext || attachmentRisk(name) === 'open') return null;
  const base = stripInvisible(name).replace(/[.\s]+$/, '');
  const before = windowsExtension(base.slice(0, base.length - ext.length - 1));
  return before && DIRECT_OPEN_EXTENSIONS.has(before) ? before : null;
}
