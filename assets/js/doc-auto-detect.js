/**
 * UA QMS Smart Document Type Auto-Detector (Option A: Filename + PDF/DOCX/XLSX Header & Content Scan)
 *
 * Layer 1: Instant filename matching against live database document_types (codes + full titles + aliases).
 * Layer 2: Client-side header & opening-content inspection for PDF (PDF.js), DOCX (word/header*.xml + document.xml),
 *          and XLSX (sheet names + top cells via JSZip) — works on Laragon & InfinityFree with zero server overhead.
 */
(function(global) {
    'use strict';

    const PDFJS_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
    const PDFJS_WORKER = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    const JSZIP_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js';
    const TESSERACT_CDN = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
    const TESSERACT_FAST_LANG = 'https://tessdata.projectnaptha.com/4.0.0_fast';
    const OCR_INIT_TIMEOUT_MS = 35000;
    const OCR_RUN_TIMEOUT_MS = 25000;

    let cachedOcrWorkerPromise = null;
    let activeOcrProgressCb = null;

    const CURATED_ALIASES = {
        QOP: [
            'quality operating procedures',
            'quality operating procedure',
            'quality operational procedures',
            'quality operational procedure',
            'quality operations procedure',
            'quality operations procedures'
        ],
        QMD: [
            'quality management documents',
            'quality management document',
            'quality manual'
        ],
        MLR: [
            'master list of records',
            'masterlist of records',
            'master list of quality records',
            'masterlist of quality records',
            'records master list',
            'records masterlist'
        ],
        MLF: [
            'master list of forms',
            'masterlist of forms',
            'master list of quality forms',
            'masterlist of quality forms',
            'forms master list',
            'forms masterlist'
        ],
        MLE: [
            'master list of external documents',
            'masterlist of external documents',
            'master list of external',
            'masterlist of external',
            'external documents master list',
            'external documents masterlist'
        ],
        MLP: [
            'master list of procedures',
            'masterlist of procedures',
            'procedures master list',
            'procedures masterlist'
        ],
        MLW: [
            'master list of work instructions',
            'masterlist of work instructions',
            'master list of work instruction',
            'work instructions master list',
            'work instructions masterlist'
        ],
        RISK: [
            'risk register',
            'risks register',
            'risk and opportunity register',
            'risk & opportunity register',
            'risks and opportunities register',
            'risks & opportunities register',
            'risk assessment register',
            'risk management register'
        ],
        CAR: [
            'corrective action report',
            'corrective action reports',
            'corrective action request',
            'corrective action requests',
            'corrective action form',
            'nonconformity and corrective action',
            'non-conformity and corrective action'
        ]
    };

    // Structural section signals that confirm a real QMS document's content
    // (requires multiple domain-specific headings together so unrelated essays/memos NEVER match)
    const STRUCTURAL_SIGNALS = {
        QOP: {
            minMatches: 3,
            patterns: [
                /\b(objective|objectives|purpose)\b/i,
                /\bscope\b/i,
                /\b(procedure|procedures|process\s+flow|procedure\s+details)\b/i,
                /\b(responsibilit(?:y|ies)|definition\s+of\s+terms|reference\s+documents|effectivity)\b/i
            ]
        },
        CAR: {
            minMatches: 2,
            patterns: [
                /\b(non[\s-]?conformit(?:y|ies)|non[\s-]?compliance|audit\s+finding)\b/i,
                /\broot\s+cause\b/i,
                /\bcorrective\s+action\b/i
            ]
        },
        RISK: {
            minMatches: 3,
            patterns: [
                /\brisk(?:s)?\b/i,
                /\b(likelihood|probability)\b/i,
                /\b(impact|severity|consequence)\b/i,
                /\b(mitigation|treatment|risk\s+rating|action\s+plan|opportunities)\b/i
            ]
        },
        QMD: {
            minMatches: 3,
            patterns: [
                /\bquality\s+manual\b/i,
                /\bquality\s+policy\b/i,
                /\bdocument\s+control\b/i,
                /\biso\s*9001\b/i
            ]
        }
    };

    // Common English words that may appear as a doc_code (like RISK or CAR) and should NOT trigger
    // from casual lowercase prose inside a document body (only in filename, ISO control codes, or standalone uppercase headers).
    const PROSE_SENSITIVE_CODES = new Set(['RISK', 'CAR', 'DOC', 'LOG', 'PLAN', 'FORM', 'LIST', 'NOTE']);

    const scriptCache = {};
    function loadScript(url) {
        if (scriptCache[url]) return scriptCache[url];
        scriptCache[url] = new Promise((resolve, reject) => {
            if (typeof document === 'undefined') {
                reject(new Error('No DOM environment'));
                return;
            }
            const s = document.createElement('script');
            s.src = url;
            s.async = true;
            s.onload = () => resolve();
            s.onerror = () => reject(new Error('Failed to load ' + url));
            document.head.appendChild(s);
        });
        return scriptCache[url];
    }

    async function ensurePdfJs() {
        if (typeof global.pdfjsLib !== 'undefined') {
            global.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
            return global.pdfjsLib;
        }
        await loadScript(PDFJS_CDN);
        if (global.pdfjsLib) {
            global.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
        }
        return global.pdfjsLib;
    }

    async function ensureJsZip() {
        if (typeof global.JSZip !== 'undefined') return global.JSZip;
        await loadScript(JSZIP_CDN);
        return global.JSZip;
    }

    async function ensureTesseract() {
        if (typeof global.Tesseract !== 'undefined') return global.Tesseract;
        await loadScript(TESSERACT_CDN);
        return global.Tesseract;
    }

    function withTimeout(promise, ms, label) {
        let timer = null;
        return Promise.race([
            promise.finally(() => { if (timer) clearTimeout(timer); }),
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error((label || 'Operation') + ' timed out')), ms);
            })
        ]);
    }

    async function getOcrWorker(onProgress) {
        activeOcrProgressCb = typeof onProgress === 'function' ? onProgress : null;
        if (cachedOcrWorkerPromise) {
            return cachedOcrWorkerPromise;
        }
        cachedOcrWorkerPromise = (async () => {
            if (activeOcrProgressCb) activeOcrProgressCb('Loading OCR engine...');
            const Tesseract = await ensureTesseract();
            if (!Tesseract || typeof Tesseract.createWorker !== 'function') {
                throw new Error('Tesseract.js unavailable');
            }
            if (activeOcrProgressCb) activeOcrProgressCb('Loading fast OCR language model...');
            const worker = await Tesseract.createWorker('eng', 1, {
                langPath: TESSERACT_FAST_LANG,
                logger: (m) => {
                    if (!activeOcrProgressCb || !m) return;
                    const pct = typeof m.progress === 'number' ? Math.round(m.progress * 100) : null;
                    if (m.status === 'loading language traineddata' && pct !== null) {
                        activeOcrProgressCb(`Downloading OCR language data (${pct}%)...`);
                    } else if (m.status === 'recognizing text' && pct !== null) {
                        activeOcrProgressCb(`Reading header text via OCR (${pct}%)...`);
                    }
                }
            });
            return worker;
        })();
        try {
            return await cachedOcrWorkerPromise;
        } catch (err) {
            cachedOcrWorkerPromise = null;
            throw err;
        }
    }

    /**
     * Cleans minor OCR noise & common uppercase ISO code confusions (e.g. Q0P -> QOP, MlR -> MLR)
     * strictly on token boundaries so regular words are untouched.
     */
    function normalizeOcrText(raw) {
        let txt = String(raw || '')
            .replace(/[\u2013\u2014]/g, '-')
            .replace(/[“”]/g, '"')
            .replace(/[‘’]/g, "'")
            .replace(/[ \t]+/g, ' ')
            .replace(/\r\n?/g, '\n')
            .trim();

        // Fix common OCR digit/letter mix-ups inside uppercase ISO QMS codes
        const codeFixes = [
            [/(^|[^A-Za-z0-9])Q0P(?=$|[^A-Za-z0-9])/g, '$1QOP'],
            [/(^|[^A-Za-z0-9])Q0M(?=$|[^A-Za-z0-9])/g, '$1QOM'],
            [/(^|[^A-Za-z0-9])M[1l|]R(?=$|[^A-Za-z0-9])/g, '$1MLR'],
            [/(^|[^A-Za-z0-9])M[1l|]F(?=$|[^A-Za-z0-9])/g, '$1MLF'],
            [/(^|[^A-Za-z0-9])M[1l|]E(?=$|[^A-Za-z0-9])/g, '$1MLE'],
            [/(^|[^A-Za-z0-9])M[1l|]P(?=$|[^A-Za-z0-9])/g, '$1MLP'],
            [/(^|[^A-Za-z0-9])M[1l|]W(?=$|[^A-Za-z0-9])/g, '$1MLW'],
            [/(^|[^A-Za-z0-9])R[1l|]SK(?=$|[^A-Za-z0-9])/g, '$1RISK'],
            [/\bMASTER\s*L[1l|]ST\b/gi, 'MASTER LIST'],
            [/\bOPERAT[1l|]NG\b/gi, 'OPERATING'],
            [/\bCORRECT[1l|]VE\b/gi, 'CORRECTIVE'],
            [/\bREG[1l|]STER\b/gi, 'REGISTER']
        ];
        for (const [re, rep] of codeFixes) {
            txt = txt.replace(re, rep);
        }
        return txt;
    }

    function enhanceCanvasForOcr(canvas) {
        try {
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            if (!ctx) return;
            const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
            const d = imgData.data;
            const contrast = 1.45;
            for (let i = 0; i < d.length; i += 4) {
                const gray = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
                const boosted = Math.max(0, Math.min(255, (gray - 128) * contrast + 128));
                d[i] = d[i + 1] = d[i + 2] = boosted;
            }
            ctx.putImageData(imgData, 0, 0);
        } catch (e) {
            // Non-fatal if canvas pixels cannot be enhanced
        }
    }

    async function runOcrOnCanvas(canvas, onProgress) {
        activeOcrProgressCb = typeof onProgress === 'function' ? onProgress : null;
        try {
            const worker = await withTimeout(getOcrWorker(onProgress), OCR_INIT_TIMEOUT_MS, 'OCR initialization');
            if (activeOcrProgressCb) activeOcrProgressCb('Reading header text via OCR (0%)...');
            const res = await withTimeout(worker.recognize(canvas), OCR_RUN_TIMEOUT_MS, 'OCR recognition');
            const text = res && res.data && res.data.text ? normalizeOcrText(res.data.text) : '';
            return text;
        } finally {
            activeOcrProgressCb = null;
        }
    }

    async function ocrPdfPage1Header(pdf, onProgress) {
        if (typeof document === 'undefined') return '';
        const page = await pdf.getPage(1);
        const baseVp = page.getViewport({ scale: 1 });
        const scale = Math.min(2.2, Math.max(1.4, 1450 / Math.max(300, baseVp.width)));
        const fullVp = page.getViewport({ scale });

        // Render the top 75% of Page 1 (captures letterhead, ISO control block, document title, and opening sections)
        const cropH = Math.max(320, Math.round(fullVp.height * 0.75));
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(fullVp.width);
        canvas.height = Math.min(Math.round(fullVp.height), cropH);

        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        await page.render({ canvasContext: ctx, viewport: fullVp }).promise;
        enhanceCanvasForOcr(canvas);
        return await runOcrOnCanvas(canvas, onProgress);
    }

    async function ocrImageHeader(file, onProgress) {
        if (typeof document === 'undefined' || typeof Image === 'undefined') return '';
        const objectUrl = URL.createObjectURL(file);
        try {
            const img = await new Promise((resolve, reject) => {
                const el = new Image();
                el.onload = () => resolve(el);
                el.onerror = () => reject(new Error('Unable to load image for OCR'));
                el.src = objectUrl;
            });

            const natW = img.naturalWidth || img.width || 1;
            const natH = img.naturalHeight || img.height || 1;
            // Scan the full image (capped at 1600px wide) so titles/headers anywhere on the page are captured
            const srcH = natH;

            // Normalize width to 1200-1600px for crisp OCR speed & accuracy
            const targetW = Math.min(1600, Math.max(1000, natW));
            const scale = targetW / natW;
            const dstW = Math.round(natW * scale);
            const dstH = Math.min(2400, Math.max(1, Math.round(srcH * scale)));

            const canvas = document.createElement('canvas');
            canvas.width = dstW;
            canvas.height = dstH;
            const ctx = canvas.getContext('2d', { willReadFrequently: true });
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, dstW, dstH);
            ctx.drawImage(img, 0, 0, natW, srcH, 0, 0, dstW, dstH);

            enhanceCanvasForOcr(canvas);
            return await runOcrOnCanvas(canvas, onProgress);
        } finally {
            URL.revokeObjectURL(objectUrl);
        }
    }

    function escapeRegex(str) {
        return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    function normalizeText(str) {
        return String(str || '')
            .replace(/[\u2013\u2014]/g, '-')
            .replace(/[_/\\|]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function stripExtension(fileName) {
        return String(fileName || '').replace(/\.[^.]+$/, '');
    }

    function decodeXmlEntities(str) {
        return String(str || '')
            .replace(/&amp;/g, '&')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"')
            .replace(/&apos;/g, "'")
            .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
            .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
    }

    function extractWordXmlText(xml) {
        if (!xml) return '';
        const withBreaks = String(xml)
            .replace(/<\/w:p>/g, '\n')
            .replace(/<\/w:tr>/g, '\n')
            .replace(/<\/w:tc>/g, ' | ')
            .replace(/<w:tab\b[^>]*\/>/g, ' ')
            .replace(/<w:br\b[^>]*\/>/g, '\n');
        const stripped = withBreaks.replace(/<[^>]+>/g, '');
        return decodeXmlEntities(stripped).replace(/[ \t]+/g, ' ').replace(/\n{2,}/g, '\n').trim();
    }

    function buildPhraseRegex(phrase) {
        const words = normalizeText(phrase).toLowerCase().split(/\s+/).filter(Boolean);
        if (words.length === 0) return null;
        const pattern = words.map(w => escapeRegex(w)).join('[\\s_\\-./]+');
        return new RegExp('(?:^|[^a-z0-9])' + pattern + '(?:s)?(?=$|[^a-z0-9])', 'i');
    }

    function buildProfiles(docTypes) {
        if (!Array.isArray(docTypes)) return [];
        return docTypes.map(dt => {
            const code = String(dt.doc_code || '').trim().toUpperCase();
            const desc = String(dt.description || '').trim();
            const escCode = escapeRegex(code);

            // Filename code token: allows QOP, QOP_CCIS, CTE-MLW, QOPv4, MLR2026, CAR-01
            // while rejecting substrings inside normal words like "career", "card", "scanned".
            const filenameCodeRe = code.length >= 2
                ? new RegExp('(?:^|[^a-zA-Z0-9])' + escCode + '(?=$|[^a-zA-Z0-9]|v\\d|\\d)', 'i')
                : null;

            // Strict ISO document control code inside document content (e.g., UA-QOP-01, QMS-MLR-02, FM-UA-CAR-01, QOP-01)
            const isoControlCodeRe = code.length >= 2
                ? new RegExp('(?:^|[^A-Za-z0-9])(?:(?:UA|QMS|TLMC|FM|ISO|DOC)[\\-\\s_./]+){0,3}' + escCode + '(?:[\\-_./]+\\d{1,4}|[\\-_/]+(?:REV|V)\\d|\\b(?=\\s*[-–:]\\s*\\d))', 'i')
                : null;

            // Standalone uppercase code token in header (e.g. "CODE: MLW" or "QOP" on its own cell/line)
            const strictUpperCodeRe = code.length >= 2
                ? new RegExp('(?:^|[^A-Za-z0-9])' + escCode + '(?=$|[^A-Za-z0-9])')
                : null;

            // Phrase regexes from description + curated aliases
            const phraseSet = new Set();
            if (desc) {
                phraseSet.add(desc.toLowerCase());
                if (/^master\s+list\s+/i.test(desc)) {
                    phraseSet.add(desc.toLowerCase().replace(/^master\s+list\s+/i, 'masterlist '));
                }
            }
            if (CURATED_ALIASES[code]) {
                CURATED_ALIASES[code].forEach(a => phraseSet.add(a.toLowerCase()));
            }

            const phraseRegexes = [];
            phraseSet.forEach(p => {
                const re = buildPhraseRegex(p);
                if (re) phraseRegexes.push({ phrase: p, re });
            });

            return {
                doc_type_id: String(dt.doc_type_id),
                doc_code: code,
                description: desc,
                isProseSensitive: PROSE_SENSITIVE_CODES.has(code),
                filenameCodeRe,
                isoControlCodeRe,
                strictUpperCodeRe,
                phraseRegexes
            };
        });
    }

    /**
     * Pure deterministic classifier (also usable in unit tests without browser APIs).
     */
    function classify(input, docTypes) {
        const profiles = buildProfiles(docTypes);
        if (profiles.length === 0) {
            return { status: 'none', best: null, candidates: [], confidence: 'none', sourceLabel: '', conflictNote: '' };
        }

        const rawFileName = String((input && input.fileName) || '');
        const cleanFileName = stripExtension(rawFileName);
        const headerText = String((input && input.headerText) || '').slice(0, 2200);
        const bodyText = String((input && input.bodyText) || '').slice(0, 12000);
        const combinedContent = (headerText + '\n' + bodyText).trim();
        const hasReadableContent = combinedContent.length >= 20;

        const scored = profiles.map(p => {
            let fileScore = 0;
            let contentScore = 0;
            const fileReasons = [];
            const contentReasons = [];

            // --- Zone 1: Filename ---
            if (cleanFileName) {
                let matchedFilePhrase = false;
                for (const pr of p.phraseRegexes) {
                    if (pr.re.test(cleanFileName)) {
                        fileScore = Math.max(fileScore, 115);
                        fileReasons.push(`filename title "${pr.phrase}"`);
                        matchedFilePhrase = true;
                        break;
                    }
                }
                if (p.filenameCodeRe && p.filenameCodeRe.test(cleanFileName)) {
                    fileScore = Math.max(fileScore, 100);
                    if (!matchedFilePhrase) {
                        fileReasons.push(`filename code "${p.doc_code}"`);
                    }
                }
            }

            // --- Zone 2: Document Header / Footer / Sheet Name / Page 1 Top Block ---
            if (headerText) {
                let matchedHeaderPhrase = false;
                for (const pr of p.phraseRegexes) {
                    if (pr.re.test(headerText)) {
                        contentScore = Math.max(contentScore, 125);
                        contentReasons.push(`document header "${p.description}"`);
                        matchedHeaderPhrase = true;
                        break;
                    }
                }
                if (p.isoControlCodeRe && p.isoControlCodeRe.test(headerText)) {
                    contentScore = Math.max(contentScore, 110);
                    if (!matchedHeaderPhrase) {
                        contentReasons.push(`document control code "${p.doc_code}"`);
                    }
                } else if (!p.isProseSensitive && p.strictUpperCodeRe && p.strictUpperCodeRe.test(headerText)) {
                    contentScore = Math.max(contentScore, 95);
                    if (!matchedHeaderPhrase) {
                        contentReasons.push(`header code "${p.doc_code}"`);
                    }
                }
            }

            // --- Zone 3: Expanded Document Body (up to 3 pages / 12,000 chars) ---
            if (bodyText && contentScore < 110) {
                for (const pr of p.phraseRegexes) {
                    if (pr.re.test(bodyText)) {
                        const bodyPts = 85;
                        if (bodyPts > contentScore) {
                            contentScore = bodyPts;
                            contentReasons.push(`document text "${p.description}"`);
                        }
                        break;
                    }
                }
                if (p.isoControlCodeRe && p.isoControlCodeRe.test(bodyText)) {
                    const codePts = 90;
                    if (codePts > contentScore) {
                        contentScore = codePts;
                        contentReasons.push(`document control code "${p.doc_code}"`);
                    }
                }
            }

            // --- Zone 4: Structural QMS Section Confirmation (only when multiple ISO sections appear together) ---
            if (combinedContent && contentScore < 80 && STRUCTURAL_SIGNALS[p.doc_code]) {
                const sig = STRUCTURAL_SIGNALS[p.doc_code];
                let hitCount = 0;
                for (const re of sig.patterns) {
                    if (re.test(combinedContent)) hitCount++;
                }
                if (hitCount >= sig.minMatches) {
                    contentScore = Math.max(contentScore, 80);
                    contentReasons.push(`document structure (${hitCount} matching ${p.doc_code} sections)`);
                }
            }

            const totalScore = fileScore + contentScore;
            return {
                doc_type_id: p.doc_type_id,
                doc_code: p.doc_code,
                description: p.description,
                fileScore,
                contentScore,
                totalScore,
                fileReasons,
                contentReasons
            };
        });

        scored.sort((a, b) => b.totalScore - a.totalScore || b.contentScore - a.contentScore || b.fileScore - a.fileScore);

        const top = scored[0];
        const second = scored[1] || { totalScore: 0 };

        if (!top || top.totalScore < 65) {
            return { status: 'none', best: null, candidates: [], confidence: 'none', sourceLabel: '', conflictNote: '', hasReadableContent };
        }

        // Content-First Conflict Check:
        // Whenever the document's actual content clearly identifies a type (contentScore >= 80)
        // AND the filename points to a DIFFERENT type (fileScore >= 100), TRUST THE CONTENT
        // and report a clear Filename-vs-Content mismatch note!
        const topFile = scored.slice().sort((a, b) => b.fileScore - a.fileScore)[0];
        const topContent = scored.slice().sort((a, b) => b.contentScore - a.contentScore)[0];
        let conflictNote = '';

        if (topFile && topContent && topFile.fileScore >= 100 && topContent.contentScore >= 80 && topFile.doc_type_id !== topContent.doc_type_id) {
            const chosen = topContent;
            conflictNote = `Mislabeled file detected: Filename says "${topFile.doc_code}", but the actual document content is "${chosen.doc_code} - ${chosen.description}".`;
            return {
                status: 'matched',
                best: chosen,
                candidates: [chosen, topFile],
                confidence: chosen.contentScore >= 105 ? 'high' : 'medium',
                sourceLabel: 'document content (overrides filename)',
                conflictNote,
                hasReadableContent
            };
        }

        // Filename-Only Unverified Content Guard:
        // If we successfully read the document's content (hasReadableContent === true),
        // and the filename claims a QMS type (fileScore >= 100),
        // BUT the actual content inside has ZERO evidence of matching that type (contentScore === 0):
        // DO NOT blindly accept the filename! Flag as 'filename_unverified' so fake/wrong files named e.g. "QOP.pdf" are caught!
        if (hasReadableContent && top.fileScore >= 100 && top.contentScore === 0) {
            return {
                status: 'filename_unverified',
                best: top,
                candidates: [top],
                confidence: 'low',
                sourceLabel: 'filename only (content did not match)',
                conflictNote: `Filename says "${top.doc_code}", but the actual content inside this file does not match "${top.doc_code} - ${top.description}".`,
                hasReadableContent
            };
        }

        // Ambiguity guard: two different types scored almost identically
        if (second.totalScore >= 65 && (top.totalScore - second.totalScore) < 15) {
            return {
                status: 'ambiguous',
                best: null,
                candidates: scored.filter(c => c.totalScore >= 65 && (top.totalScore - c.totalScore) < 15).slice(0, 3),
                confidence: 'low',
                sourceLabel: 'multiple signals',
                conflictNote: '',
                hasReadableContent
            };
        }

        let sourceLabel = 'filename';
        if (top.fileScore > 0 && top.contentScore > 0) {
            sourceLabel = 'filename & document content';
        } else if (top.contentScore > 0) {
            sourceLabel = 'document content';
        }

        const margin = top.totalScore - second.totalScore;
        const confidence = (top.totalScore >= 100 && margin >= 25) ? 'high' : 'medium';

        return {
            status: 'matched',
            best: top,
            candidates: scored.filter(c => c.totalScore >= 65).slice(0, 3),
            confidence,
            sourceLabel,
            conflictNote,
            hasReadableContent
        };
    }

    // --- File Content Extractors (Browser Only) ---

    async function extractPdfText(file, onProgress) {
        const pdfjsLib = await ensurePdfJs();
        if (!pdfjsLib) return { headerText: '', bodyText: '', ocrUsed: false, ocrFailed: false };

        const buf = await file.arrayBuffer();
        const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(buf) });
        const pdf = await loadingTask.promise;

        let combined = '';
        let ocrUsed = false;
        let ocrFailed = false;
        try {
            const pagesToRead = Math.min(pdf.numPages, 3);
            for (let p = 1; p <= pagesToRead; p++) {
                const page = await pdf.getPage(p);
                const tc = await page.getTextContent();
                const lines = [];
                let lastY = null;
                let line = '';
                for (const item of tc.items) {
                    const str = item.str || '';
                    const y = item.transform ? Math.round(item.transform[5]) : null;
                    if (lastY !== null && y !== null && Math.abs(y - lastY) > 4) {
                        if (line.trim()) lines.push(line.trim());
                        line = str;
                    } else {
                        line += (line && str && !line.endsWith(' ') && !str.startsWith(' ') ? ' ' : '') + str;
                    }
                    lastY = y;
                }
                if (line.trim()) lines.push(line.trim());
                combined += (combined ? '\n' : '') + lines.join('\n');
                if (combined.length >= 12000) break;
            }

            // If PDF has little/no selectable text (scanned image PDF), run Page-1 Header OCR automatically
            if (combined.trim().length < 25) {
                try {
                    const ocrText = await ocrPdfPage1Header(pdf, onProgress);
                    combined = ocrText || '';
                    ocrUsed = true;
                } catch (ocrErr) {
                    ocrFailed = true;
                    console.warn('[UaQmsDocDetector] PDF Header OCR skipped:', ocrErr.message);
                    return {
                        headerText: '',
                        bodyText: '',
                        ocrUsed: false,
                        ocrFailed: true,
                        ocrError: ocrErr.message || 'OCR failed'
                    };
                }
            }
        } finally {
            try { pdf.destroy(); } catch (e) {}
        }

        return {
            headerText: combined.slice(0, 2200),
            bodyText: combined.slice(0, 12000),
            ocrUsed,
            ocrFailed,
            ocrError: ''
        };
    }

    async function extractDocxText(file) {
        const JSZip = await ensureJsZip();
        if (!JSZip) return { headerText: '', bodyText: '' };

        const buf = await file.arrayBuffer();
        const zip = await JSZip.loadAsync(buf);

        const headerParts = [];
        // Read BOTH Word headers AND footers (ISO document control codes often live in headers or footers)
        const hfFiles = Object.keys(zip.files).filter(name => /^word\/(header|footer)\d*\.xml$/i.test(name)).sort();
        for (const hf of hfFiles) {
            const xml = await zip.files[hf].async('string');
            const txt = extractWordXmlText(xml);
            if (txt) headerParts.push(txt);
        }

        let bodyFull = '';
        if (zip.files['word/document.xml']) {
            const docXml = await zip.files['word/document.xml'].async('string');
            bodyFull = extractWordXmlText(docXml);
        }

        const headerText = (headerParts.join('\n') + '\n' + bodyFull.slice(0, 1500)).trim();
        return {
            headerText: headerText.slice(0, 2200),
            bodyText: bodyFull.slice(0, 12000)
        };
    }

    async function extractXlsxText(file) {
        const JSZip = await ensureJsZip();
        if (!JSZip) return { headerText: '', bodyText: '' };

        const buf = await file.arrayBuffer();
        const zip = await JSZip.loadAsync(buf);

        const sheetNames = [];
        if (zip.files['xl/workbook.xml']) {
            const wbXml = await zip.files['xl/workbook.xml'].async('string');
            const matches = wbXml.matchAll(/<sheet\b[^>]*\bname="([^"]+)"/gi);
            for (const m of matches) {
                const nm = decodeXmlEntities(m[1]).trim();
                if (nm && !/^sheet\d+$/i.test(nm)) sheetNames.push(nm);
            }
        }

        const strings = [];
        if (zip.files['xl/sharedStrings.xml']) {
            const ssXml = await zip.files['xl/sharedStrings.xml'].async('string');
            const siMatches = ssXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gi);
            let count = 0;
            for (const m of siMatches) {
                const txt = decodeXmlEntities(m[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
                if (txt) {
                    strings.push(txt);
                    count++;
                    if (count >= 300) break;
                }
            }
        }

        // Also grab inline strings from sheet1 if sharedStrings was empty
        if (strings.length === 0 && zip.files['xl/worksheets/sheet1.xml']) {
            const s1Xml = await zip.files['xl/worksheets/sheet1.xml'].async('string');
            const inlineMatches = s1Xml.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gi);
            let count = 0;
            for (const m of inlineMatches) {
                const txt = decodeXmlEntities(m[1]).replace(/\s+/g, ' ').trim();
                if (txt) {
                    strings.push(txt);
                    count++;
                    if (count >= 200) break;
                }
            }
        }

        const headerText = (sheetNames.join(' | ') + '\n' + strings.slice(0, 35).join('\n')).trim();
        const bodyText = strings.join('\n');
        return {
            headerText: headerText.slice(0, 2200),
            bodyText: bodyText.slice(0, 12000)
        };
    }

    async function extractFileContent(file, onProgress) {
        if (!file || !file.name) return { headerText: '', bodyText: '', contentScanned: false, ocrUsed: false, ocrFailed: false };
        const ext = file.name.split('.').pop().toLowerCase();

        // Guard against huge files slowing down the browser (> 25MB PDF/Office skip deep parse and use filename)
        if (file.size && file.size > 25 * 1024 * 1024) {
            return { headerText: '', bodyText: '', contentScanned: false, ocrUsed: false, ocrFailed: false };
        }

        try {
            if (ext === 'pdf') {
                const res = await extractPdfText(file, onProgress);
                return { ...res, contentScanned: true };
            }
            if (ext === 'docx') {
                const res = await extractDocxText(file);
                return { ...res, contentScanned: true, ocrUsed: false, ocrFailed: false };
            }
            if (ext === 'xlsx') {
                const res = await extractXlsxText(file);
                return { ...res, contentScanned: true, ocrUsed: false, ocrFailed: false };
            }
            if (ext === 'jpg' || ext === 'jpeg' || ext === 'png') {
                try {
                    const ocrText = await ocrImageHeader(file, onProgress);
                    return {
                        headerText: ocrText.slice(0, 1500),
                        bodyText: ocrText.slice(0, 4000),
                        contentScanned: true,
                        ocrUsed: true,
                        ocrFailed: false,
                        ocrError: ''
                    };
                } catch (ocrErr) {
                    console.warn('[UaQmsDocDetector] Image Header OCR skipped:', ocrErr.message);
                    return { headerText: '', bodyText: '', contentScanned: true, ocrUsed: false, ocrFailed: true, ocrError: ocrErr.message || 'OCR failed' };
                }
            }
        } catch (err) {
            console.warn('[UaQmsDocDetector] Content scan skipped:', err.message);
        }
        return { headerText: '', bodyText: '', contentScanned: false, ocrUsed: false, ocrFailed: false };
    }

    /**
     * Full 2-layer async detection (+ automatic Page-1 Header OCR for scanned PDFs & JPG/PNG):
     * 1. Extracts text from PDF/DOCX/XLSX (or runs Page-1 Header OCR if PDF is scanned or file is JPG/PNG)
     * 2. Classifies with Content-First priority so mislabeled files are caught cleanly!
     */
    async function detectFile(file, docTypes, options) {
        const onProgress = options && typeof options.onProgress === 'function' ? options.onProgress : null;
        if (!file || !Array.isArray(docTypes) || docTypes.length === 0) {
            return { status: 'none', best: null, candidates: [], confidence: 'none', sourceLabel: '', conflictNote: '', contentScanned: false, ocrUsed: false, ocrFailed: false };
        }
        const extracted = await extractFileContent(file, onProgress);
        const result = classify({
            fileName: file.name,
            headerText: extracted.headerText,
            bodyText: extracted.bodyText
        }, docTypes);
        result.contentScanned = extracted.contentScanned;
        result.ocrUsed = Boolean(extracted.ocrUsed);
        result.ocrFailed = Boolean(extracted.ocrFailed);
        result.ocrError = extracted.ocrError || '';
        const rawPreview = String(extracted.headerText || extracted.bodyText || '').replace(/\s+/g, ' ').trim();
        result.extractedPreview = rawPreview.length > 140 ? rawPreview.slice(0, 140) + '...' : rawPreview;

        // Clarify source label when OCR actually supplied the matched content
        if (result.ocrUsed && result.best && result.best.contentScore > 0) {
            if (result.conflictNote) {
                result.sourceLabel = 'scanned header OCR (overrides filename)';
            } else if (result.best.fileScore > 0) {
                result.sourceLabel = 'filename & scanned header (OCR)';
            } else {
                result.sourceLabel = 'scanned header (OCR)';
            }
        }
        return result;
    }

    const api = {
        classify,
        detectFile,
        buildProfiles,
        normalizeOcrText
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = api;
    }
    global.UaQmsDocDetector = api;
})(typeof window !== 'undefined' ? window : globalThis);
