/**
 * UA QMS Unified Page Annotator & Revision Viewer (v4.0)
 *
 * Shared 1:1 visual annotation experience for QMO Reviewers (edit mode) and Deans/Units (read-only view):
 * - Auto-Save (debounced 1.5s) with in-flight save queueing, flush-on-close, and clear Retry state if offline.
 * - Optional notes attachable to EVERY page markup (Highlights, Cross-Outs, Freehand Drawings, & Pinned Notes)
 *   with matching #N badges on the page and in the sidebar.
 * - Fixed base-width rendering (850px DOCX/Image/Text, fixed-scale PDF canvases) inside scaled wrappers
 *   guarantees 1:1 identical markup placement across all screens and zoom levels (45% - 200%, Fit Width, Fit Page).
 * - Direct stage.scrollTo() smooth scrolling + maroon focus pulse ring when clicking ANY markup in the sidebar.
 * - Pointer Events (mouse + touch/stylus) for drawing, Ctrl+Z (Undo), and Ctrl+S (Instant Save).
 */
(function() {
    if (window.QmsDocEditor) return;

    const MAMMOTH_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/mammoth/1.8.0/mammoth.browser.min.js';
    const PDFJS_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
    const PDFJS_WORKER = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    const AUTO_SAVE_DELAY_MS = 1500;

    const COLOR_META = {
        yellow: {
            label: 'Needs Revision',
            short: 'Revise',
            bg: 'rgba(254, 240, 138, 0.50)',
            border: 'rgba(202, 138, 4, 0.60)',
            badgeBg: '#fef9c3',
            badgeBorder: '#eab308',
            badgeText: '#854d0e',
            swatch: '#fef08a'
        },
        red: {
            label: 'Error / Remove',
            short: 'Error',
            bg: 'rgba(254, 202, 202, 0.55)',
            border: 'rgba(220, 38, 38, 0.60)',
            badgeBg: '#fee2e2',
            badgeBorder: '#ef4444',
            badgeText: '#991b1b',
            swatch: '#fecaca'
        },
        green: {
            label: 'Approved / Keep',
            short: 'Approved',
            bg: 'rgba(187, 247, 208, 0.50)',
            border: 'rgba(22, 163, 74, 0.60)',
            badgeBg: '#dcfce7',
            badgeBorder: '#22c55e',
            badgeText: '#166534',
            swatch: '#bbf7d0'
        }
    };

    const TOOL_TIPS = {
        'highlight-yellow': 'Yellow (Needs Revision): Drag over any area to highlight it. Click a highlight anytime to add a note. (Auto-saves)',
        'highlight-red':    'Red (Error / Remove): Drag over incorrect content to mark it for removal. Click any markup to attach a note.',
        'highlight-green':  'Green (Approved / Keep): Drag over verified or approved sections. Press Ctrl+Z to undo.',
        'strike':           'Cross Out: Drag horizontally across text to strike it out for deletion. Click it to add an optional note.',
        'note':             'Pin Note: Click or tap anywhere on the page to place a numbered reviewer note.',
        'pen':              'Draw: Drag freely to circle, underline, or point to an area. Works with mouse, stylus, or touch.'
    };

    const scriptCache = {};
    function loadExternalScript(url) {
        if (scriptCache[url]) return scriptCache[url];
        scriptCache[url] = new Promise((resolve, reject) => {
            const s = document.createElement('script');
            s.src = url;
            s.onload = () => resolve();
            s.onerror = () => reject(new Error('Failed to load ' + url));
            document.head.appendChild(s);
        });
        return scriptCache[url];
    }

    async function ensureMammoth() {
        if (typeof window.mammoth !== 'undefined') return window.mammoth;
        await loadExternalScript(MAMMOTH_CDN);
        return window.mammoth;
    }

    async function ensurePdfJs() {
        if (typeof window.pdfjsLib !== 'undefined') {
            window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
            return window.pdfjsLib;
        }
        await loadExternalScript(PDFJS_CDN);
        if (window.pdfjsLib) {
            window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER;
        }
        return window.pdfjsLib;
    }

    function normalizeDocPath(filePath) {
        if (!filePath) return '';
        let clean = String(filePath).replace(/\\/g, '/').trim();
        if (clean.startsWith('http://') || clean.startsWith('https://')) return clean;
        const isInDashboard = window.location.pathname.includes('/dashboard/');
        if (isInDashboard) {
            if (clean.startsWith('../../')) return clean;
            if (clean.startsWith('../')) return '../' + clean;
            return '../../' + clean.replace(/^\/+/, '');
        }
        return clean;
    }

    function esc(str) {
        return String(str ?? '').replace(/[&<>"']/g, ch => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
        }[ch]));
    }

    function sanitizeHtml(html) {
        const tmp = document.createElement('div');
        tmp.innerHTML = String(html || '');
        tmp.querySelectorAll('script, iframe, object, embed, form, meta, link').forEach(el => el.remove());
        tmp.querySelectorAll('*').forEach(el => {
            Array.from(el.attributes).forEach(attr => {
                const name = attr.name.toLowerCase();
                const val = (attr.value || '').trim().toLowerCase();
                if (name.startsWith('on') || ((name === 'href' || name === 'src') && val.startsWith('javascript:'))) {
                    el.removeAttribute(attr.name);
                }
            });
        });
        return tmp.innerHTML;
    }

    function confirmAction(message, onConfirm) {
        if (typeof window.showThemeConfirm === 'function') {
            window.showThemeConfirm(message, onConfirm);
        } else if (window.confirm(message)) {
            onConfirm();
        }
    }

    function clamp(val, min, max) {
        return Math.max(min, Math.min(max, val));
    }

    function formatShortTime() {
        return new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    }

    function injectStyles() {
        if (document.getElementById('qms-doc-editor-styles')) return;
        const style = document.createElement('style');
        style.id = 'qms-doc-editor-styles';
        style.textContent = `
            #qms-doc-editor-modal { font-family: 'Plus Jakarta Sans', system-ui, sans-serif; }
            .qms-paper-sheet {
                background: #ffffff;
                width: 850px;
                min-width: 850px;
                min-height: 980px;
                box-sizing: border-box;
                padding: 44px 52px;
                color: #111827;
                font-size: 14px;
                line-height: 1.65;
                font-family: 'Plus Jakarta Sans', Arial, sans-serif;
                overflow-wrap: break-word;
                word-break: break-word;
                pointer-events: none;
                user-select: none;
            }
            .qms-paper-sheet h1 { font-size: 1.5rem; font-weight: 700; margin: 0.75em 0 0.4em; }
            .qms-paper-sheet h2 { font-size: 1.25rem; font-weight: 700; margin: 0.75em 0 0.4em; }
            .qms-paper-sheet h3 { font-size: 1.1rem; font-weight: 700; margin: 0.6em 0 0.35em; }
            .qms-paper-sheet p { margin: 0 0 0.65em; }
            .qms-paper-sheet ul { list-style: disc; padding-left: 1.5em; margin: 0.5em 0; }
            .qms-paper-sheet ol { list-style: decimal; padding-left: 1.5em; margin: 0.5em 0; }
            .qms-paper-sheet table { border-collapse: collapse; width: 100%; margin: 12px 0; font-size: 13px; table-layout: fixed; }
            .qms-paper-sheet th, .qms-paper-sheet td { border: 1px solid #9ca3af; padding: 6px 10px; vertical-align: top; }
            .qms-paper-sheet th { background: #f3f4f6; font-weight: 700; }
            .qms-paper-sheet img { max-width: 100%; height: auto; }
            .qms-paper-sheet mark, .qms-paper-sheet .rev-hl-yellow { background: #fef08a; padding: 1px 2px; border-radius: 2px; }
            .qms-paper-sheet .rev-hl-red { background: #fecaca; padding: 1px 2px; border-radius: 2px; }
            .qms-paper-sheet .rev-hl-green { background: #bbf7d0; padding: 1px 2px; border-radius: 2px; }
            .qms-paper-sheet .rev-edit-text { color: #800000; font-weight: 700; text-decoration: underline; background: #fff1f2; padding: 0 3px; border-radius: 2px; }
            .qms-paper-sheet .rev-strike { color: #b91c1c; text-decoration: line-through; background: #fee2e2; padding: 0 2px; }

            .qms-tool-btn {
                display: inline-flex; align-items: center; gap: 6px;
                padding: 6px 11px; min-height: 36px; border-radius: 8px; font-size: 12px; font-weight: 700;
                border: 1px solid #d1d5db; background: #ffffff; color: #374151;
                cursor: pointer; transition: all 0.15s ease; white-space: nowrap; flex-shrink: 0;
            }
            .qms-tool-btn:hover { background: #f3f4f6; border-color: #9ca3af; }
            .qms-tool-btn.active { background: #800000; color: #ffffff; border-color: #800000; box-shadow: 0 2px 6px rgba(128, 0, 0, 0.28); }
            .qms-tool-btn.active i { color: #FFD700 !important; }

            .qms-hdr-btn {
                display: inline-flex; align-items: center; justify-content: center; gap: 5px;
                padding: 6px 10px; min-height: 34px; border-radius: 7px; font-size: 11px; font-weight: 700;
                background: rgba(255, 255, 255, 0.14); color: #ffffff;
                border: 1px solid rgba(255, 255, 255, 0.16);
                cursor: pointer; transition: background 0.15s ease; white-space: nowrap; flex-shrink: 0;
            }
            .qms-hdr-btn:hover { background: rgba(255, 255, 255, 0.25); }
            .qms-hdr-btn:disabled { opacity: 0.4; cursor: not-allowed; }
            .qms-no-scrollbar { -ms-overflow-style: none; scrollbar-width: none; }
            .qms-no-scrollbar::-webkit-scrollbar { display: none; }

            .qms-page-scaler {
                position: relative;
                margin: 0 auto 24px;
                flex-shrink: 0;
            }
            .qms-visual-page-wrap {
                position: absolute;
                top: 0;
                left: 0;
                transform-origin: top left;
                background: #ffffff;
                box-shadow: 0 6px 24px rgba(0, 0, 0, 0.18);
                border-radius: 4px;
                user-select: none;
            }
            .qms-visual-overlay {
                position: absolute;
                inset: 0;
                z-index: 10;
                transition: opacity 0.15s ease;
            }
            .qms-visual-overlay.edit-touch {
                touch-action: none;
            }
            .qms-visual-overlay.markups-hidden {
                opacity: 0;
                pointer-events: none;
            }

            .qms-annot-rect {
                position: absolute;
                pointer-events: auto;
                border-radius: 3px;
                box-sizing: border-box;
                transition: box-shadow 0.2s ease;
            }
            .qms-annot-rect.editable { cursor: pointer; }
            .qms-annot-rect.editable:hover { outline: 2px solid #800000; }
            .qms-annot-rect .qms-annot-del-btn { opacity: 0; pointer-events: none; transition: opacity 0.15s ease; }
            .qms-annot-rect:hover .qms-annot-del-btn { opacity: 1; pointer-events: auto; }

            .qms-annot-pen-box {
                position: absolute;
                pointer-events: auto;
                border-radius: 4px;
                border: 1px dashed transparent;
                transition: border-color 0.15s ease, box-shadow 0.2s ease;
            }
            .qms-annot-pen-box.editable { cursor: pointer; }
            .qms-annot-pen-box.editable:hover { border-color: rgba(128, 0, 0, 0.55); background: rgba(128, 0, 0, 0.04); }
            .qms-annot-pen-box .qms-annot-del-btn { opacity: 0; pointer-events: none; transition: opacity 0.15s ease; }
            .qms-annot-pen-box:hover .qms-annot-del-btn { opacity: 1; pointer-events: auto; }

            /* Compact #N corner badge shown on highlights/cross-outs/drawings that have a note */
            .qms-annot-num-tag {
                position: absolute;
                top: -10px;
                left: -6px;
                background: #800000;
                color: #ffffff;
                font-size: 9px;
                font-weight: 800;
                line-height: 1;
                padding: 2px 5px;
                border-radius: 999px;
                border: 1.5px solid #ffffff;
                box-shadow: 0 2px 5px rgba(0,0,0,0.28);
                pointer-events: none;
                z-index: 25;
                white-space: nowrap;
            }

            .qms-annot-callout {
                position: absolute;
                z-index: 20;
                min-width: 130px;
                max-width: 270px;
                background: #fffbeb;
                border: 2px solid #800000;
                color: #7f1d1d;
                border-radius: 8px;
                padding: 6px 10px;
                font-size: 12px;
                font-weight: 600;
                line-height: 1.4;
                box-shadow: 0 6px 16px rgba(0, 0, 0, 0.22);
                white-space: pre-wrap;
                word-break: break-word;
                transition: box-shadow 0.2s ease, transform 0.2s ease;
            }
            .qms-annot-callout.editable { cursor: pointer; }
            .qms-annot-callout.editable:hover { background: #fef3c7; }
            .qms-annot-callout-badge {
                display: inline-flex;
                align-items: center;
                justify-content: center;
                background: #800000;
                color: #ffffff;
                font-size: 10px;
                font-weight: 800;
                padding: 1px 6px;
                border-radius: 999px;
                margin-right: 5px;
                vertical-align: middle;
            }
            .qms-annot-del-btn {
                position: absolute;
                top: -10px;
                right: -10px;
                width: 20px;
                height: 20px;
                border-radius: 999px;
                background: #800000;
                color: #ffffff;
                font-size: 11px;
                font-weight: 700;
                display: flex;
                align-items: center;
                justify-content: center;
                cursor: pointer;
                border: 2px solid #ffffff;
                box-shadow: 0 2px 6px rgba(0,0,0,0.28);
                z-index: 30;
            }
            .qms-annot-del-btn:hover { background: #dc2626; transform: scale(1.1); }

            @keyframes qmsFocusPulse {
                0%   { box-shadow: 0 0 0 0 rgba(128, 0, 0, 0.75); }
                50%  { box-shadow: 0 0 0 8px rgba(128, 0, 0, 0.28); }
                100% { box-shadow: 0 0 0 0 rgba(128, 0, 0, 0); }
            }
            .qms-item-pulse {
                outline: 3px solid #800000 !important;
                outline-offset: 2px;
                animation: qmsFocusPulse 0.6s ease-in-out 3;
                z-index: 35 !important;
            }
            .qms-sidebar-card-active {
                border-color: #800000 !important;
                box-shadow: 0 0 0 2px rgba(128, 0, 0, 0.2);
                background: #fffbeb !important;
            }
        `;
        document.head.appendChild(style);
    }

    class QmsDocEditorController {
        constructor() {
            this.state = {
                documentId: null,
                mode: 'view', // 'edit' (QMO Reviewer) or 'view' (Dean / Unit)
                doc: null,
                annotation: null,
                visualTool: 'highlight-yellow',
                showMarkups: true,
                zoom: 1,
                totalPages: 1,
                currentPage: 1,
                comments: [],
                visualItems: [], // { id, page, type, color, x, y, w, h, text, note, points }
                rawExtractedHtml: '',
                rawExtractedDocId: null,
                hasUnsavedChanges: false,
                isSaving: false,
                pendingResave: false,
                saveFailed: false,
                autoSaveTimer: null,
                onSavedCallback: null,
                fileExt: '',
                pendingNote: null // { kind: 'pin-create'|'pin-edit'|'markup-note', overlay, pageNum, xPct, yPct, itemId }
            };
            injectStyles();
            this.ensureModalDom();
        }

        ensureModalDom() {
            if (document.getElementById('qms-doc-editor-modal')) return;
            const html = `
                <div id="qms-doc-editor-modal" class="fixed inset-0 bg-black/75 z-[10050] hidden items-center justify-center p-0 sm:p-2 md:p-4 backdrop-blur-sm">
                    <div class="bg-white rounded-none sm:rounded-2xl shadow-2xl w-full max-w-[1460px] h-[100dvh] sm:h-[95vh] flex flex-col overflow-hidden">
                        <!-- Bar 1: Maroon Header -->
                        <div class="px-3 md:px-5 py-2.5 bg-[#800000] text-white flex flex-col lg:flex-row lg:items-center lg:justify-between gap-2 flex-shrink-0">
                            <div class="min-w-0 flex items-center justify-between gap-2 flex-1">
                                <div class="min-w-0 flex items-center gap-2.5 flex-1">
                                    <div class="w-8 h-8 rounded-lg bg-white/15 flex items-center justify-center flex-shrink-0">
                                        <i class="fas fa-highlighter text-sm text-[#FFD700]"></i>
                                    </div>
                                    <div class="min-w-0 flex-1">
                                        <div class="flex items-center gap-2">
                                            <h3 id="qms-ed-title" class="font-bold text-sm truncate">Page Annotator</h3>
                                            <span id="qms-ed-mode-pill" class="hidden md:inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-white/15 text-red-50 flex-shrink-0"></span>
                                        </div>
                                        <p id="qms-ed-subtitle" class="text-[11px] text-red-100 truncate">Loading document...</p>
                                    </div>
                                </div>
                                <!-- Mobile quick Close button -->
                                <button type="button" onclick="QmsDocEditor.close()" class="lg:hidden px-2.5 py-2 bg-red-900 hover:bg-red-950 text-white rounded-lg text-xs font-bold transition flex-shrink-0" title="Close (ESC)">
                                    <i class="fas fa-times"></i>
                                </button>
                            </div>

                            <!-- Controls -->
                            <div class="flex items-center gap-1.5 flex-shrink-0 overflow-x-auto qms-no-scrollbar pb-0.5 lg:pb-0">
                                <!-- Multi-page Navigation -->
                                <div id="qms-ed-page-nav" class="hidden items-center bg-black/20 rounded-lg p-0.5 flex-shrink-0">
                                    <button type="button" id="qms-ed-prev-page" onclick="QmsDocEditor.goToPage(QmsDocEditor.state.currentPage - 1)" class="px-2 py-1.5 text-xs font-bold text-white hover:bg-white/15 rounded disabled:opacity-35" title="Previous page">
                                        <i class="fas fa-chevron-left"></i>
                                    </button>
                                    <span id="qms-ed-page-indicator" class="px-2 text-[11px] font-bold whitespace-nowrap">Page 1 / 1</span>
                                    <button type="button" id="qms-ed-next-page" onclick="QmsDocEditor.goToPage(QmsDocEditor.state.currentPage + 1)" class="px-2 py-1.5 text-xs font-bold text-white hover:bg-white/15 rounded disabled:opacity-35" title="Next page">
                                        <i class="fas fa-chevron-right"></i>
                                    </button>
                                </div>

                                <!-- Zoom & Fit Controls -->
                                <div class="inline-flex items-center bg-black/20 rounded-lg p-0.5 flex-shrink-0">
                                    <button type="button" onclick="QmsDocEditor.zoomOut()" class="px-2 py-1.5 text-xs font-bold text-white hover:bg-white/15 rounded" title="Zoom Out (Ctrl + Scroll)">
                                        <i class="fas fa-minus"></i>
                                    </button>
                                    <button type="button" id="qms-ed-zoom-label" onclick="QmsDocEditor.setZoom(1)" class="px-2 py-1.5 text-[11px] font-bold text-white hover:bg-white/15 rounded min-w-[44px] text-center" title="Click to reset to 100%">100%</button>
                                    <button type="button" onclick="QmsDocEditor.zoomIn()" class="px-2 py-1.5 text-xs font-bold text-white hover:bg-white/15 rounded" title="Zoom In (Ctrl + Scroll)">
                                        <i class="fas fa-plus"></i>
                                    </button>
                                    <div class="w-px h-4 bg-white/20 mx-0.5"></div>
                                    <button type="button" onclick="QmsDocEditor.fitWidth()" class="px-2 py-1.5 text-[11px] font-bold text-white hover:bg-white/15 rounded whitespace-nowrap" title="Fit document width cleanly to screen">
                                        Fit
                                    </button>
                                    <button type="button" onclick="QmsDocEditor.fitPage()" class="hidden sm:inline-block px-2 py-1.5 text-[11px] font-bold text-white hover:bg-white/15 rounded whitespace-nowrap" title="Fit entire page vertically on screen">
                                        Fit Page
                                    </button>
                                </div>

                                <!-- Mobile/Tablet Notes Drawer Toggle -->
                                <button type="button" id="qms-ed-toggle-sidebar-btn" onclick="QmsDocEditor.toggleMobileSidebar()" class="lg:hidden qms-hdr-btn" title="Toggle Markups & Notes panel">
                                    <i class="fas fa-list-ul"></i>
                                    <span>Notes</span>
                                    <span id="qms-ed-mobile-notes-count" class="px-1.5 py-0.2 rounded-full bg-[#FFD700] text-[#800000] text-[10px] font-extrabold leading-tight">0</span>
                                </button>

                                <!-- Markups Visibility Toggle -->
                                <button type="button" id="qms-ed-toggle-markups-btn" onclick="QmsDocEditor.toggleMarkups()" class="qms-hdr-btn" title="Show or hide reviewer markups on the page">
                                    <i class="fas fa-eye"></i> <span class="hidden lg:inline">Hide Markups</span>
                                </button>

                                <!-- Download Original -->
                                <a id="qms-ed-download-btn" href="#" target="_blank" class="hidden qms-hdr-btn" title="Download submitted file">
                                    <i class="fas fa-download"></i> <span class="hidden xl:inline">Download</span>
                                </a>

                                <!-- Live Auto-Save Status Pill (Admin Edit Mode) -->
                                <button type="button" id="qms-ed-save-badge" onclick="QmsDocEditor.handleSaveBadgeClick()" class="hidden items-center gap-1 px-2.5 py-1.5 rounded-md text-[10px] font-extrabold transition flex-shrink-0 whitespace-nowrap"></button>

                                <!-- Manual Instant Save Button (Admin Edit Mode) -->
                                <button type="button" id="qms-ed-save-btn" onclick="QmsDocEditor.save(false)" class="hidden px-3 py-1.5 min-h-[34px] bg-[#FFD700] hover:bg-yellow-400 text-[#800000] rounded-lg text-xs font-extrabold shadow transition items-center gap-1.5 flex-shrink-0 whitespace-nowrap" title="Save immediately (Ctrl+S) — Auto-Save is also active">
                                    <i class="fas fa-save"></i> <span>Save</span>
                                </button>

                                <!-- Desktop Close -->
                                <button type="button" onclick="QmsDocEditor.close()" class="hidden lg:inline-flex px-2.5 py-1.5 min-h-[34px] items-center justify-center bg-red-900 hover:bg-red-950 text-white rounded-lg text-xs font-bold transition flex-shrink-0" title="Close (ESC)">
                                    <i class="fas fa-times"></i>
                                </button>
                            </div>
                        </div>

                        <!-- Bar 2A: QMO Reviewer Toolbar (Edit Mode Only) -->
                        <div id="qms-ed-visual-toolbar" class="hidden px-3 sm:px-4 py-2 bg-gray-50 border-b border-gray-200 flex flex-nowrap sm:flex-wrap items-center gap-1.5 flex-shrink-0 overflow-x-auto qms-no-scrollbar">
                            <span class="hidden sm:inline text-[10px] font-bold uppercase text-gray-500 mr-0.5 flex-shrink-0">Highlight:</span>
                            <button type="button" data-vtool="highlight-yellow" class="qms-tool-btn active" onclick="QmsDocEditor.setVisualTool('highlight-yellow')" title="Drag to highlight areas that need revision">
                                <span class="w-3 h-3 rounded-sm bg-[#fef08a] border border-yellow-600 flex-shrink-0"></span> Revise
                            </button>
                            <button type="button" data-vtool="highlight-red" class="qms-tool-btn" onclick="QmsDocEditor.setVisualTool('highlight-red')" title="Drag to mark errors or sections to remove">
                                <span class="w-3 h-3 rounded-sm bg-[#fecaca] border border-red-600 flex-shrink-0"></span> Error / Remove
                            </button>
                            <button type="button" data-vtool="highlight-green" class="qms-tool-btn" onclick="QmsDocEditor.setVisualTool('highlight-green')" title="Drag to mark verified or approved sections">
                                <span class="w-3 h-3 rounded-sm bg-[#bbf7d0] border border-green-600 flex-shrink-0"></span> Approved
                            </button>
                            <div class="w-px h-5 bg-gray-300 mx-0.5 flex-shrink-0"></div>
                            <button type="button" data-vtool="strike" class="qms-tool-btn" onclick="QmsDocEditor.setVisualTool('strike')" title="Drag across text to strike it out for deletion">
                                <i class="fas fa-strikethrough text-red-700"></i> Cross Out
                            </button>
                            <button type="button" data-vtool="note" class="qms-tool-btn" onclick="QmsDocEditor.setVisualTool('note')" title="Click anywhere on the page to place a numbered note">
                                <i class="fas fa-thumbtack text-[#800000]"></i> Pin Note
                            </button>
                            <button type="button" data-vtool="pen" class="qms-tool-btn" onclick="QmsDocEditor.setVisualTool('pen')" title="Draw freehand circles, underlines, or arrows">
                                <i class="fas fa-pen text-[#800000]"></i> Draw
                            </button>
                            <div class="sm:ml-auto flex items-center gap-1.5 flex-shrink-0">
                                <button type="button" class="qms-tool-btn" onclick="QmsDocEditor.undoVisual()" title="Undo last markup (Ctrl+Z)">
                                    <i class="fas fa-undo"></i> Undo
                                </button>
                                <button type="button" class="qms-tool-btn text-red-700" onclick="QmsDocEditor.clearVisual()" title="Clear all visual markups on this document">
                                    <i class="fas fa-trash-alt"></i> Clear All
                                </button>
                            </div>
                        </div>

                        <!-- Bar 2B: Read-Only Color Legend Bar (Dean / Unit View Mode Only) -->
                        <div id="qms-ed-unit-legend" class="hidden px-3 sm:px-4 py-2 bg-amber-50/90 border-b border-amber-200 flex flex-nowrap sm:flex-wrap items-center justify-between gap-x-4 gap-y-1.5 text-[11px] text-gray-800 flex-shrink-0 overflow-x-auto qms-no-scrollbar">
                            <div class="flex flex-nowrap sm:flex-wrap items-center gap-x-3.5 gap-y-1 flex-shrink-0">
                                <span class="font-bold text-[#800000] inline-flex items-center gap-1 whitespace-nowrap"><i class="fas fa-palette"></i> Legend:</span>
                                <span class="inline-flex items-center gap-1 font-semibold whitespace-nowrap"><span class="w-3 h-3 rounded-sm inline-block bg-[#fef08a] border border-yellow-600"></span> Needs Revision</span>
                                <span class="inline-flex items-center gap-1 font-semibold whitespace-nowrap"><span class="w-3 h-3 rounded-sm inline-block bg-[#fecaca] border border-red-600"></span> Error / Remove</span>
                                <span class="inline-flex items-center gap-1 font-semibold whitespace-nowrap"><span class="w-3 h-3 rounded-sm inline-block bg-[#bbf7d0] border border-green-600"></span> Approved / Keep</span>
                                <span class="inline-flex items-center gap-1 font-semibold whitespace-nowrap"><span class="w-3.5 h-0.5 inline-block bg-red-700 rounded"></span> Cross Out</span>
                                <span class="inline-flex items-center gap-1 font-semibold whitespace-nowrap"><span class="inline-flex items-center justify-center w-3.5 h-3.5 rounded bg-[#fffbeb] border border-[#800000] text-[#800000] text-[8px] font-extrabold">#</span> Pinned / Noted</span>
                                <span class="inline-flex items-center gap-1 font-semibold whitespace-nowrap"><i class="fas fa-pen text-[10px] text-red-700"></i> Draw</span>
                            </div>
                            <span class="text-[11px] text-amber-900 font-semibold hidden md:inline whitespace-nowrap">
                                <i class="fas fa-hand-pointer mr-1"></i>Click any item on the right to jump straight to it
                            </span>
                        </div>

                        <!-- Main Workspace -->
                        <div class="flex-1 min-h-0 flex flex-col lg:flex-row overflow-hidden relative">
                            <!-- Document Stage -->
                            <div id="qms-ed-stage" class="flex-1 overflow-auto bg-gray-200 p-2.5 sm:p-4 md:p-6">
                                <div class="h-full flex flex-col items-center justify-center text-gray-500">
                                    <i class="fas fa-spinner fa-spin text-3xl mb-2 text-[#800000]"></i>
                                    <p class="text-sm font-semibold">Loading document...</p>
                                </div>
                            </div>

                            <!-- Right Sidebar: Unified Review Markups & Notes (Collapsible drawer on mobile/tablet) -->
                            <aside id="qms-ed-sidebar" class="hidden lg:flex w-full lg:w-80 border-t lg:border-t-0 lg:border-l border-gray-200 bg-white flex-col max-h-[48dvh] lg:max-h-none flex-shrink-0 shadow-lg lg:shadow-none">
                                <div class="px-4 py-2.5 border-b border-gray-200 bg-gray-50 flex items-center justify-between gap-2">
                                    <h4 class="text-xs font-bold uppercase tracking-wider text-gray-700 flex items-center gap-1.5">
                                        <i class="fas fa-list-ul text-[#800000]"></i> Markups &amp; Notes
                                    </h4>
                                    <div class="flex items-center gap-2">
                                        <span id="qms-ed-notes-count" class="text-[10px] font-bold px-2 py-0.5 rounded-full bg-red-50 text-[#800000] border border-red-200">0</span>
                                        <button type="button" onclick="QmsDocEditor.toggleMobileSidebar(false)" class="lg:hidden p-1 text-gray-500 hover:text-gray-800 rounded" title="Hide notes panel">
                                            <i class="fas fa-chevron-down text-xs"></i>
                                        </button>
                                    </div>
                                </div>
                                <div id="qms-ed-notes-list" class="flex-1 overflow-y-auto p-3 space-y-2 text-xs">
                                    <p class="text-gray-400 text-center py-6">No markups or notes yet.</p>
                                </div>
                                <div id="qms-ed-add-note-box" class="hidden p-3 border-t border-gray-200 bg-gray-50 space-y-2">
                                    <label class="block text-[10px] font-bold uppercase text-gray-500">Add General Document Note</label>
                                    <textarea id="qms-ed-general-note" rows="2" placeholder="Optional overall note for the unit..." class="w-full p-2.5 border border-gray-300 rounded-lg text-xs focus:ring-1 focus:ring-[#800000] outline-none resize-none"></textarea>
                                    <button type="button" onclick="QmsDocEditor.addGeneralNote()" class="w-full py-2 bg-[#800000] hover:bg-red-900 text-white rounded-lg text-xs font-bold transition">
                                        <i class="fas fa-plus mr-1"></i> Add General Note
                                    </button>
                                </div>
                            </aside>
                        </div>

                        <!-- Status Footer -->
                        <div class="px-3 sm:px-4 py-2 bg-gray-50 border-t border-gray-200 flex flex-wrap items-center justify-between gap-2 text-[11px] text-gray-600 flex-shrink-0">
                            <span id="qms-ed-status-msg" class="font-medium flex items-center gap-1.5 min-w-0 truncate">
                                <i class="fas fa-info-circle text-[#800000] flex-shrink-0"></i>
                                <span id="qms-ed-status-text" class="truncate">Ready</span>
                            </span>
                            <div class="flex items-center gap-2.5 flex-shrink-0 ml-auto">
                                <span id="qms-ed-summary-msg" class="font-bold text-[#800000] text-[11px]"></span>
                                <button type="button" id="qms-ed-proceed-revision-btn" onclick="QmsDocEditor.proceedToRevision()" class="hidden px-3 py-1.5 bg-[#800000] hover:bg-red-900 text-white rounded-lg text-xs font-bold shadow-sm transition items-center gap-1.5 whitespace-nowrap" title="Save annotations and proceed to Request Revisions">
                                    <i class="fas fa-undo-alt text-[10px]"></i> <span>Return for Revisions</span> <i class="fas fa-arrow-right text-[10px]"></i>
                                </button>
                            </div>
                        </div>
                    </div>
                </div>

                <!-- Clean Native Note Dialog (Supports Pinned Notes AND Optional Notes on Any Markup) -->
                <div id="qms-pin-note-modal" class="fixed inset-0 bg-black/50 hidden items-center justify-center p-4 backdrop-blur-xs" style="z-index: 200010;">
                    <div class="bg-white rounded-xl shadow-2xl w-full max-w-md overflow-hidden border border-gray-200">
                        <div class="px-5 py-3.5 bg-[#800000] text-white flex items-center justify-between">
                            <h4 class="font-bold text-sm flex items-center gap-2">
                                <i class="fas fa-comment-alt text-[#FFD700]"></i>
                                <span id="qms-pin-note-title">Add Note</span>
                            </h4>
                            <button type="button" onclick="QmsDocEditor.cancelNoteModal()" class="text-white/80 hover:text-white">
                                <i class="fas fa-times"></i>
                            </button>
                        </div>
                        <div class="p-5 space-y-3">
                            <p id="qms-pin-note-desc" class="text-xs text-gray-500">Enter a note or instruction for this markup:</p>
                            <textarea id="qms-pin-note-input" rows="3" placeholder="e.g. Update dates to match 1st Quarter 2026-2027..." class="w-full p-2.5 border border-gray-300 rounded-lg text-sm focus:ring-2 focus:ring-[#800000] focus:border-transparent outline-none resize-none"></textarea>
                            <div class="flex items-center justify-between gap-2 pt-1">
                                <button type="button" id="qms-pin-note-clear-btn" onclick="QmsDocEditor.clearNoteInModal()" class="hidden px-3 py-2 text-red-700 hover:bg-red-50 rounded-lg text-xs font-bold transition">
                                    <i class="fas fa-trash-alt mr-1"></i> Remove Note
                                </button>
                                <span id="qms-pin-note-shortcut" class="text-[10px] text-gray-400">Ctrl + Enter to save</span>
                                <div class="flex items-center gap-2 ml-auto">
                                    <button type="button" onclick="QmsDocEditor.cancelNoteModal()" class="px-4 py-2 border border-gray-200 hover:bg-gray-50 text-gray-700 rounded-lg text-xs font-bold transition">Cancel</button>
                                    <button type="button" id="qms-pin-note-confirm-btn" onclick="QmsDocEditor.confirmNoteModal()" class="px-4 py-2 bg-[#800000] hover:bg-red-900 text-white rounded-lg text-xs font-bold transition shadow-sm">
                                        <i class="fas fa-check mr-1"></i> Save Note
                                    </button>
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
            `;
            document.body.insertAdjacentHTML('beforeend', html);

            const stage = document.getElementById('qms-ed-stage');
            if (stage) {
                stage.addEventListener('wheel', (e) => {
                    if (e.ctrlKey || e.metaKey) {
                        e.preventDefault();
                        if (e.deltaY < 0) this.zoomIn();
                        else this.zoomOut();
                    }
                }, { passive: false });

                stage.addEventListener('scroll', () => this.syncCurrentPageFromScroll(), { passive: true });
            }

            // Keyboard shortcuts: Esc, Ctrl+Enter (in note dialog), Ctrl+S (Instant Save), Ctrl+Z (Undo)
            document.addEventListener('keydown', (e) => {
                const pinModal = document.getElementById('qms-pin-note-modal');
                if (pinModal && !pinModal.classList.contains('hidden')) {
                    if (e.key === 'Escape') {
                        this.cancelNoteModal();
                    } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                        e.preventDefault();
                        this.confirmNoteModal();
                    }
                    return;
                }

                const modal = document.getElementById('qms-doc-editor-modal');
                if (!modal || modal.classList.contains('hidden')) return;

                if (e.key === 'Escape') {
                    this.close();
                    return;
                }

                if (this.state.mode === 'edit' && (e.ctrlKey || e.metaKey)) {
                    const key = e.key.toLowerCase();
                    if (key === 's') {
                        e.preventDefault();
                        this.save(false);
                        return;
                    }
                    const tag = (document.activeElement?.tagName || '').toLowerCase();
                    if (key === 'z' && tag !== 'input' && tag !== 'textarea') {
                        e.preventDefault();
                        this.undoVisual();
                    }
                }
            });
        }

        async open(documentId, mode = 'view', onSavedCallback = null, options = null) {
            this.ensureModalDom();
            if (this.state.autoSaveTimer) {
                clearTimeout(this.state.autoSaveTimer);
                this.state.autoSaveTimer = null;
            }
            this.state.documentId = Number(documentId);
            this.state.mode = mode === 'edit' ? 'edit' : 'view';
            this.state.onSavedCallback = typeof onSavedCallback === 'function' ? onSavedCallback : null;
            this.state.onProceedToRevision = options && typeof options.onProceedToRevision === 'function' ? options.onProceedToRevision : null;
            this.state.hasUnsavedChanges = false;
            this.state.isSaving = false;
            this.state.pendingResave = false;
            this.state.saveFailed = false;
            this.state.showMarkups = true;
            this.state.zoom = 1;
            this.state.totalPages = 1;
            this.state.currentPage = 1;
            this.state.comments = [];
            this.state.visualItems = [];
            this.state.rawExtractedHtml = '';
            this.state.rawExtractedDocId = null;
            this.state.pendingNote = null;

            const saveBtn = document.getElementById('qms-ed-save-btn');
            if (saveBtn) {
                saveBtn.disabled = false;
                saveBtn.innerHTML = '<i class="fas fa-save"></i> <span>Save</span>';
            }
            this.updateSaveBadge(this.state.mode === 'edit' ? 'ready' : 'hidden');
            this.updateMarkupsToggleBtn();
            this.updatePageNav();

            const modal = document.getElementById('qms-doc-editor-modal');
            modal.classList.remove('hidden');
            modal.classList.add('flex');
            document.body.style.overflow = 'hidden';
            this.toggleMobileSidebar(false);

            const stage = document.getElementById('qms-ed-stage');
            stage.scrollTop = 0;
            stage.scrollLeft = 0;
            stage.innerHTML = `<div class="h-full flex flex-col items-center justify-center text-gray-500"><i class="fas fa-spinner fa-spin text-3xl mb-2 text-[#800000]"></i><p class="text-sm font-semibold">Loading document &amp; saved annotations...</p></div>`;

            try {
                const res = await fetch(`../../api/document_editor_api.php?action=get&document_id=${encodeURIComponent(documentId)}&_t=${Date.now()}`, { cache: 'no-store' });
                const data = await res.json();
                if (!data.success || !data.document) {
                    throw new Error(data.error || 'Could not load document details.');
                }

                this.state.doc = data.document;
                this.state.annotation = data.annotation;
                const ext = (data.document.file_name || '').split('.').pop().toLowerCase();
                this.state.fileExt = ext;

                if (data.annotation && data.annotation.annotations_json) {
                    try {
                        const parsed = JSON.parse(data.annotation.annotations_json);
                        if (Array.isArray(parsed.comments)) this.state.comments = parsed.comments;
                        if (Array.isArray(parsed.visualItems)) this.state.visualItems = parsed.visualItems;
                    } catch (e) {}
                }

                // Enforce server-side read-only lock for finalized, returned, or archived (superseded) documents
                if (data.can_edit === false && this.state.mode === 'edit') {
                    this.state.mode = 'view';
                }

                const isEdit = this.state.mode === 'edit';
                this.updateSaveBadge(isEdit ? 'ready' : 'hidden');
                document.getElementById('qms-ed-title').textContent = data.document.file_name;
                document.getElementById('qms-ed-subtitle').textContent =
                    `${data.document.office_name} · ${data.document.doc_code} · Rev ${data.document.version_number}` +
                    (data.annotation && data.annotation.updated_at ? ` · Last saved ${data.annotation.updated_at}` : '');

                const modePill = document.getElementById('qms-ed-mode-pill');
                if (modePill) {
                    if (isEdit) {
                        modePill.textContent = 'Reviewer Mode · Auto-Save';
                    } else {
                        const st = data.document.status || '';
                        const stLabel = st === 'Archived' ? 'Archived (Superseded)' : st;
                        modePill.textContent = stLabel ? `Read-Only · ${stLabel}` : 'Read-Only View';
                    }
                }

                const toolbar = document.getElementById('qms-ed-visual-toolbar');
                const unitLegend = document.getElementById('qms-ed-unit-legend');
                const addNoteBox = document.getElementById('qms-ed-add-note-box');
                const dlBtn = document.getElementById('qms-ed-download-btn');

                saveBtn.classList.toggle('hidden', !isEdit);
                saveBtn.classList.toggle('inline-flex', isEdit);
                toolbar.classList.toggle('hidden', !isEdit);
                unitLegend.classList.toggle('hidden', isEdit);
                addNoteBox.classList.toggle('hidden', !isEdit);

                dlBtn.href = normalizeDocPath(data.document.file_path);
                dlBtn.setAttribute('download', data.document.file_name);
                dlBtn.classList.remove('hidden');
                dlBtn.classList.add('inline-flex');

                if (isEdit) {
                    this.setVisualTool('highlight-yellow');
                } else {
                    const st = data.document.status || '';
                    if (st === 'Archived') {
                        this.setStatus('Read-only history: A newer revision has already been submitted for this document.');
                    } else if (st === 'Approved') {
                        this.setStatus('Read-only: This document is already Approved and cataloged in the repository.');
                    } else if (st === 'Revision') {
                        this.setStatus('Read-only: Already returned to the unit for revision.');
                    } else {
                        this.setStatus('Click any markup or note in the right panel to jump directly to it on the page.');
                    }
                }

                await this.renderVisualPages(normalizeDocPath(data.document.file_path), ext);
                this.renderSidebar();
                this.updateMarkupSummary();

                requestAnimationFrame(() => this.fitWidth());
            } catch (err) {
                stage.innerHTML = `<div class="max-w-md mx-auto mt-16 bg-white p-6 rounded-xl shadow text-center"><i class="fas fa-exclamation-triangle text-3xl text-red-500 mb-2"></i><h4 class="font-bold text-gray-900 mb-1">Unable to Open Document</h4><p class="text-xs text-gray-600">${esc(err.message)}</p></div>`;
                this.setStatus('Failed to load document.');
            }
        }

        async close() {
            const doClose = () => {
                if (this.state.autoSaveTimer) {
                    clearTimeout(this.state.autoSaveTimer);
                    this.state.autoSaveTimer = null;
                }
                const modal = document.getElementById('qms-doc-editor-modal');
                if (modal) {
                    modal.classList.add('hidden');
                    modal.classList.remove('flex');
                }
                const pinModal = document.getElementById('qms-pin-note-modal');
                if (pinModal) {
                    pinModal.classList.add('hidden');
                    pinModal.classList.remove('flex');
                }
                document.body.style.overflow = 'auto';
            };

            // Flush any pending Auto-Save cleanly before closing
            if (this.state.mode === 'edit' && (this.state.hasUnsavedChanges || this.state.autoSaveTimer)) {
                this.setStatus('Saving latest annotations before closing...');
                const ok = await this.save(true);
                if (!ok) {
                    confirmAction('Could not auto-save your latest annotations (connection error). Close without saving?', doClose);
                    return;
                }
            }
            doClose();
        }

        toggleMobileSidebar(forceState = null) {
            const sidebar = document.getElementById('qms-ed-sidebar');
            if (!sidebar) return;
            const currentlyOpen = !sidebar.classList.contains('hidden');
            const open = forceState === null ? !currentlyOpen : Boolean(forceState);
            if (open) {
                sidebar.classList.remove('hidden');
                sidebar.classList.add('flex');
            } else {
                sidebar.classList.add('hidden');
                sidebar.classList.remove('flex');
            }
        }

        // --- Zoom, Fit Width, Fit Page & Page Navigation ---
        setZoom(newZoom) {
            this.state.zoom = clamp(Math.round(Number(newZoom) * 100) / 100, 0.30, 2.0);
            this.applyZoom();
        }

        zoomIn() {
            this.setZoom(this.state.zoom + 0.15);
        }

        zoomOut() {
            this.setZoom(this.state.zoom - 0.15);
        }

        fitWidth() {
            const stage = document.getElementById('qms-ed-stage');
            const firstWrap = stage ? stage.querySelector('.qms-visual-page-wrap') : null;
            if (!stage || !firstWrap) {
                this.setZoom(1);
                return;
            }
            const baseW = Number(firstWrap.dataset.baseW) || 850;
            const gutter = window.innerWidth < 640 ? 20 : 48;
            const availW = Math.max(260, stage.clientWidth - gutter);
            this.setZoom(clamp(availW / baseW, 0.30, 1.35));
        }

        fitPage() {
            const stage = document.getElementById('qms-ed-stage');
            const firstWrap = stage ? stage.querySelector('.qms-visual-page-wrap') : null;
            if (!stage || !firstWrap) {
                this.setZoom(1);
                return;
            }
            const baseW = Number(firstWrap.dataset.baseW) || 850;
            const baseH = Number(firstWrap.dataset.baseH) || 1100;
            const gutter = window.innerWidth < 640 ? 20 : 48;
            const availW = Math.max(260, stage.clientWidth - gutter);
            const availH = Math.max(240, stage.clientHeight - 56);
            this.setZoom(clamp(Math.min(availW / baseW, availH / baseH), 0.30, 1.35));
        }

        applyZoom() {
            const z = this.state.zoom;
            const lbl = document.getElementById('qms-ed-zoom-label');
            if (lbl) lbl.textContent = Math.round(z * 100) + '%';

            document.querySelectorAll('#qms-ed-stage .qms-page-scaler').forEach(scaler => {
                const wrap = scaler.querySelector('.qms-visual-page-wrap');
                if (!wrap) return;
                const baseW = Number(wrap.dataset.baseW) || 850;
                const baseH = Number(wrap.dataset.baseH) || 980;
                scaler.style.width = Math.round(baseW * z) + 'px';
                scaler.style.height = Math.round(baseH * z) + 'px';
                wrap.style.width = baseW + 'px';
                wrap.style.height = baseH + 'px';
                wrap.style.transform = `scale(${z})`;
            });
        }

        updatePageNav() {
            const nav = document.getElementById('qms-ed-page-nav');
            const ind = document.getElementById('qms-ed-page-indicator');
            const prev = document.getElementById('qms-ed-prev-page');
            const next = document.getElementById('qms-ed-next-page');
            if (!nav || !ind) return;

            const show = this.state.totalPages > 1;
            nav.classList.toggle('hidden', !show);
            nav.classList.toggle('inline-flex', show);
            ind.textContent = `Page ${this.state.currentPage} / ${this.state.totalPages}`;
            if (prev) prev.disabled = this.state.currentPage <= 1;
            if (next) next.disabled = this.state.currentPage >= this.state.totalPages;
        }

        goToPage(pageNum) {
            const targetPage = clamp(Number(pageNum) || 1, 1, this.state.totalPages);
            const stage = document.getElementById('qms-ed-stage');
            const scaler = stage ? stage.querySelector(`.qms-page-scaler[data-page="${targetPage}"]`) : null;
            if (!stage || !scaler) return;
            this.state.currentPage = targetPage;
            this.updatePageNav();

            const stageRect = stage.getBoundingClientRect();
            const scalerRect = scaler.getBoundingClientRect();
            const top = stage.scrollTop + (scalerRect.top - stageRect.top) - 24;
            stage.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
        }

        syncCurrentPageFromScroll() {
            if (this.state.totalPages <= 1) return;
            const stage = document.getElementById('qms-ed-stage');
            if (!stage) return;
            const stageMid = stage.getBoundingClientRect().top + stage.clientHeight * 0.35;
            let closest = 1;
            let bestDist = Infinity;
            stage.querySelectorAll('.qms-page-scaler').forEach(sc => {
                const r = sc.getBoundingClientRect();
                const dist = Math.abs(r.top - stageMid);
                if (dist < bestDist) {
                    bestDist = dist;
                    closest = Number(sc.dataset.page) || 1;
                }
            });
            if (closest !== this.state.currentPage) {
                this.state.currentPage = closest;
                this.updatePageNav();
            }
        }

        // --- Markups Toggle & Auto-Save State Indicator ---
        toggleMarkups() {
            this.state.showMarkups = !this.state.showMarkups;
            this.updateMarkupsToggleBtn();
            document.querySelectorAll('#qms-ed-stage .qms-visual-overlay').forEach(ov => {
                ov.classList.toggle('markups-hidden', !this.state.showMarkups);
            });
        }

        updateMarkupsToggleBtn() {
            const btn = document.getElementById('qms-ed-toggle-markups-btn');
            if (!btn) return;
            if (this.state.showMarkups) {
                btn.innerHTML = '<i class="fas fa-eye"></i> <span class="hidden lg:inline">Hide Markups</span>';
                btn.style.background = 'rgba(255, 255, 255, 0.14)';
            } else {
                btn.innerHTML = '<i class="fas fa-eye-slash"></i> <span class="hidden lg:inline">Show Markups</span>';
                btn.style.background = 'rgba(0, 0, 0, 0.35)';
            }
        }

        handleSaveBadgeClick() {
            if (this.state.saveFailed || this.state.hasUnsavedChanges) {
                this.save(false);
            }
        }

        updateSaveBadge(status, extraText = '') {
            const badge = document.getElementById('qms-ed-save-badge');
            if (!badge) return;
            if (this.state.mode !== 'edit' || status === 'hidden') {
                badge.classList.add('hidden');
                badge.classList.remove('inline-flex');
                return;
            }
            badge.classList.remove('hidden');
            badge.classList.add('inline-flex');

            if (status === 'ready') {
                badge.className = 'inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] font-bold bg-white/15 text-red-50 cursor-default';
                badge.innerHTML = '<i class="fas fa-cloud-check"></i> Auto-Save ON';
                badge.title = 'Changes save automatically';
            } else if (status === 'unsaved') {
                badge.className = 'inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] font-extrabold bg-amber-300 text-amber-950 cursor-pointer hover:bg-amber-200';
                badge.innerHTML = '<i class="fas fa-circle text-[7px]"></i> Pending Auto-Save...';
                badge.title = 'Click to save right now';
            } else if (status === 'saving') {
                badge.className = 'inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] font-extrabold bg-sky-200 text-sky-950 cursor-default';
                badge.innerHTML = '<i class="fas fa-spinner fa-spin text-[9px]"></i> Saving...';
                badge.title = 'Saving annotations...';
            } else if (status === 'saved') {
                badge.className = 'inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] font-extrabold bg-emerald-400 text-emerald-950 cursor-default';
                badge.innerHTML = `<i class="fas fa-check"></i> ${esc(extraText || 'Auto-saved')}`;
                badge.title = 'All annotations are saved';
            } else if (status === 'error') {
                badge.className = 'inline-flex items-center gap-1 px-2 py-1 rounded-md text-[10px] font-extrabold bg-red-600 text-white border border-red-200 cursor-pointer hover:bg-red-500';
                badge.innerHTML = '<i class="fas fa-exclamation-triangle text-[9px]"></i> Save Failed · Retry';
                badge.title = 'Click to retry saving';
            }
        }

        markDirty() {
            if (this.state.mode !== 'edit') return;
            this.state.hasUnsavedChanges = true;
            this.state.saveFailed = false;
            this.updateSaveBadge('unsaved');
            this.scheduleAutoSave();
        }

        scheduleAutoSave() {
            if (this.state.mode !== 'edit') return;
            if (this.state.autoSaveTimer) {
                clearTimeout(this.state.autoSaveTimer);
            }
            this.state.autoSaveTimer = setTimeout(() => {
                this.state.autoSaveTimer = null;
                if (this.state.hasUnsavedChanges) {
                    this.save(true);
                }
            }, AUTO_SAVE_DELAY_MS);
        }

        async extractDocxHtml(fileUrl) {
            if (this.state.rawExtractedHtml && this.state.rawExtractedDocId === this.state.documentId) {
                return this.state.rawExtractedHtml;
            }
            const mammoth = await ensureMammoth();
            const response = await fetch(fileUrl + (fileUrl.includes('?') ? '&' : '?') + '_t=' + Date.now());
            if (!response.ok) throw new Error('Could not fetch DOCX file.');
            const arrayBuffer = await response.arrayBuffer();
            const result = await mammoth.convertToHtml({ arrayBuffer });
            const html = result.value || '<p><em>(Document appears empty)</em></p>';
            this.state.rawExtractedHtml = html;
            this.state.rawExtractedDocId = this.state.documentId;
            return html;
        }

        createScaledPageFrame(container, pageNum, totalPages, labelText, baseW, baseH) {
            const pageLabel = document.createElement('div');
            pageLabel.className = 'text-[11px] font-bold text-gray-600 mb-1.5';
            pageLabel.textContent = labelText || `Page ${pageNum} of ${totalPages}`;
            container.appendChild(pageLabel);

            const scaler = document.createElement('div');
            scaler.className = 'qms-page-scaler';
            scaler.dataset.page = String(pageNum);
            scaler.style.width = baseW + 'px';
            scaler.style.height = baseH + 'px';

            const wrap = document.createElement('div');
            wrap.className = 'qms-visual-page-wrap';
            wrap.dataset.page = String(pageNum);
            wrap.dataset.baseW = String(baseW);
            wrap.dataset.baseH = String(baseH);
            wrap.style.width = baseW + 'px';
            wrap.style.height = baseH + 'px';

            scaler.appendChild(wrap);
            container.appendChild(scaler);
            return { scaler, wrap };
        }

        async renderVisualPages(fileUrl, ext) {
            const stage = document.getElementById('qms-ed-stage');
            stage.innerHTML = `<div class="h-full flex flex-col items-center justify-center text-gray-500"><i class="fas fa-spinner fa-spin text-2xl mb-2 text-[#800000]"></i><p class="text-xs font-semibold">Rendering document pages...</p></div>`;

            const container = document.createElement('div');
            container.className = 'flex flex-col items-center min-w-fit';
            container.id = 'qms-visual-pages-container';
            const isEdit = this.state.mode === 'edit';

            try {
                if (ext === 'pdf') {
                    const pdfjsLib = await ensurePdfJs();
                    const pdf = await pdfjsLib.getDocument(fileUrl).promise;
                    this.state.totalPages = pdf.numPages;
                    this.state.currentPage = 1;
                    this.updatePageNav();

                    stage.innerHTML = '';
                    stage.appendChild(container);

                    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
                        const page = await pdf.getPage(pageNum);
                        const viewport = page.getViewport({ scale: 1.5 });
                        const baseW = Math.round(viewport.width);
                        const baseH = Math.round(viewport.height);

                        const { wrap } = this.createScaledPageFrame(
                            container, pageNum, pdf.numPages, `Page ${pageNum} of ${pdf.numPages}`, baseW, baseH
                        );

                        const canvas = document.createElement('canvas');
                        canvas.width = baseW;
                        canvas.height = baseH;
                        canvas.style.display = 'block';
                        wrap.appendChild(canvas);

                        const overlay = document.createElement('div');
                        overlay.className = 'qms-visual-overlay' + (isEdit ? ' edit-touch' : '') + (this.state.showMarkups ? '' : ' markups-hidden');
                        overlay.dataset.page = String(pageNum);
                        wrap.appendChild(overlay);

                        await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
                        this.bindVisualOverlayEvents(overlay, pageNum);
                        this.renderPageVisualItems(overlay, pageNum);
                    }
                    this.applyZoom();
                } else if (['jpg', 'jpeg', 'png', 'gif', 'webp'].includes(ext)) {
                    this.state.totalPages = 1;
                    this.state.currentPage = 1;
                    this.updatePageNav();

                    stage.innerHTML = '';
                    stage.appendChild(container);

                    const { wrap } = this.createScaledPageFrame(container, 1, 1, 'Page 1 of 1', 850, 980);

                    const img = document.createElement('img');
                    img.src = fileUrl;
                    img.alt = this.state.doc?.file_name || 'Document preview';
                    img.style.width = '850px';
                    img.style.height = 'auto';
                    img.style.display = 'block';
                    img.draggable = false;
                    wrap.appendChild(img);

                    const overlay = document.createElement('div');
                    overlay.className = 'qms-visual-overlay' + (isEdit ? ' edit-touch' : '') + (this.state.showMarkups ? '' : ' markups-hidden');
                    overlay.dataset.page = '1';
                    wrap.appendChild(overlay);

                    const initOverlay = () => {
                        const naturalH = img.naturalWidth > 0 ? Math.round(850 * (img.naturalHeight / img.naturalWidth)) : 980;
                        wrap.dataset.baseH = String(naturalH);
                        this.applyZoom();
                        this.bindVisualOverlayEvents(overlay, 1);
                        this.renderPageVisualItems(overlay, 1);
                        this.fitWidth();
                    };
                    img.onload = initOverlay;
                    img.onerror = () => {
                        stage.innerHTML = `<div class="max-w-md mx-auto mt-12 bg-white p-6 rounded-xl shadow text-center"><i class="fas fa-image text-4xl text-red-400 mb-3"></i><p class="text-sm font-bold text-gray-800 mb-1">Image Preview Unavailable</p><p class="text-xs text-gray-500">The image file could not be loaded for annotation.</p></div>`;
                    };
                    if (img.complete && img.naturalWidth > 0) {
                        initOverlay();
                    }
                } else if (ext === 'docx' || ['txt', 'md', 'csv', 'html'].includes(ext)) {
                    this.state.totalPages = 1;
                    this.state.currentPage = 1;
                    this.updatePageNav();

                    let htmlContent = (this.state.annotation && this.state.annotation.edited_html) ? this.state.annotation.edited_html : '';
                    if (!htmlContent) {
                        if (ext === 'docx') {
                            htmlContent = await this.extractDocxHtml(fileUrl);
                        } else {
                            const r = await fetch(fileUrl + (fileUrl.includes('?') ? '&' : '?') + '_t=' + Date.now());
                            if (!r.ok) throw new Error('Could not load document file.');
                            const txt = await r.text();
                            htmlContent = ext === 'html' ? txt : `<pre style="white-space:pre-wrap;font-family:inherit;">${esc(txt)}</pre>`;
                        }
                    }

                    stage.innerHTML = '';
                    stage.appendChild(container);

                    const { wrap } = this.createScaledPageFrame(
                        container, 1, 1, `${this.state.doc?.file_name || 'Document'} — Page 1 of 1`, 850, 980
                    );

                    const sheet = document.createElement('div');
                    sheet.className = 'qms-paper-sheet';
                    sheet.innerHTML = sanitizeHtml(htmlContent);
                    wrap.appendChild(sheet);

                    const overlay = document.createElement('div');
                    overlay.className = 'qms-visual-overlay' + (isEdit ? ' edit-touch' : '') + (this.state.showMarkups ? '' : ' markups-hidden');
                    overlay.dataset.page = '1';
                    wrap.appendChild(overlay);

                    const syncSheetHeight = () => {
                        const measuredH = Math.max(980, sheet.scrollHeight);
                        wrap.dataset.baseH = String(measuredH);
                        this.applyZoom();
                    };
                    syncSheetHeight();
                    sheet.querySelectorAll('img').forEach(im => {
                        im.addEventListener('load', syncSheetHeight);
                    });

                    this.bindVisualOverlayEvents(overlay, 1);
                    this.renderPageVisualItems(overlay, 1);
                } else {
                    this.state.totalPages = 1;
                    this.updatePageNav();
                    stage.innerHTML = `
                        <div class="max-w-md mx-auto mt-12 bg-white p-6 rounded-xl shadow text-center">
                            <i class="fas fa-file-alt text-4xl text-gray-400 mb-3"></i>
                            <p class="text-sm font-bold text-gray-800 mb-1">Inline Preview Not Supported (.${esc(ext)})</p>
                            <p class="text-xs text-gray-500 mb-4">Download this file to review locally, and use the right panel for general notes.</p>
                            <a href="${esc(fileUrl)}" download="${esc(this.state.doc?.file_name || 'document')}" class="inline-flex items-center gap-2 px-4 py-2 bg-[#800000] hover:bg-red-900 text-white rounded-lg text-xs font-bold transition">
                                <i class="fas fa-download"></i> Download Original File
                            </a>
                        </div>`;
                }
            } catch (err) {
                stage.innerHTML = `<div class="max-w-md mx-auto mt-12 bg-white p-6 rounded-xl shadow text-center"><i class="fas fa-exclamation-triangle text-3xl text-red-500 mb-2"></i><h4 class="font-bold text-gray-900 mb-1">Could Not Render Document</h4><p class="text-xs text-gray-600">${esc(err.message || 'An unexpected error occurred while rendering this file.')}</p></div>`;
            }
        }

        setVisualTool(tool) {
            this.state.visualTool = tool;
            document.querySelectorAll('#qms-ed-visual-toolbar [data-vtool]').forEach(b => {
                b.classList.toggle('active', b.getAttribute('data-vtool') === tool);
            });
            if (!this.state.showMarkups) {
                this.toggleMarkups();
            }
            if (TOOL_TIPS[tool]) {
                this.setStatus(TOOL_TIPS[tool]);
            }
        }

        // --- Unified Note Modal (Pinned Notes + Optional Notes on Any Highlight / Cross-Out / Drawing) ---
        openNoteModal({ kind = 'pin-create', overlay = null, pageNum = 1, xPct = 0, yPct = 0, itemId = null, initialText = '', itemLabel = '' }) {
            this.state.pendingNote = { kind, overlay, pageNum, xPct, yPct, itemId };
            const modal = document.getElementById('qms-pin-note-modal');
            const title = document.getElementById('qms-pin-note-title');
            const desc = document.getElementById('qms-pin-note-desc');
            const input = document.getElementById('qms-pin-note-input');
            const confirmBtn = document.getElementById('qms-pin-note-confirm-btn');
            const clearBtn = document.getElementById('qms-pin-note-clear-btn');
            const shortcut = document.getElementById('qms-pin-note-shortcut');
            if (!modal || !input) return;

            const hasExisting = Boolean(initialText && initialText.trim());
            if (kind === 'pin-create') {
                if (title) title.textContent = `Pin Reviewer Note (Page ${pageNum})`;
                if (desc) desc.textContent = 'Enter the instruction or correction to pin directly on this spot of the document:';
                if (confirmBtn) confirmBtn.innerHTML = '<i class="fas fa-check mr-1"></i> Pin Note';
                if (clearBtn) clearBtn.classList.add('hidden');
                if (shortcut) shortcut.classList.remove('hidden');
            } else if (kind === 'pin-edit') {
                if (title) title.textContent = `Edit Pinned Note (Page ${pageNum})`;
                if (desc) desc.textContent = 'Update the reviewer instruction pinned on this spot of the document:';
                if (confirmBtn) confirmBtn.innerHTML = '<i class="fas fa-check mr-1"></i> Save Note';
                if (clearBtn) clearBtn.classList.add('hidden');
                if (shortcut) shortcut.classList.remove('hidden');
            } else {
                // Optional note on a Highlight, Cross-Out, or Freehand Drawing
                const labelText = itemLabel ? `${itemLabel} · Page ${pageNum}` : `Page ${pageNum}`;
                if (title) title.textContent = `${hasExisting ? 'Edit' : 'Add'} Note (${labelText})`;
                if (desc) desc.textContent = 'Attach an optional explanation to help the unit understand why this area was marked:';
                if (confirmBtn) confirmBtn.innerHTML = '<i class="fas fa-check mr-1"></i> Save Note';
                if (clearBtn) clearBtn.classList.toggle('hidden', !hasExisting);
                if (shortcut) shortcut.classList.toggle('hidden', hasExisting);
            }

            input.value = initialText || '';
            modal.classList.remove('hidden');
            modal.classList.add('flex');
            setTimeout(() => {
                input.focus();
                input.setSelectionRange(input.value.length, input.value.length);
            }, 30);
        }

        cancelNoteModal() {
            this.state.pendingNote = null;
            const modal = document.getElementById('qms-pin-note-modal');
            if (modal) {
                modal.classList.add('hidden');
                modal.classList.remove('flex');
            }
        }

        clearNoteInModal() {
            const pending = this.state.pendingNote;
            if (!pending || pending.kind !== 'markup-note' || !pending.itemId) return;
            const vItem = this.state.visualItems.find(v => v.id === pending.itemId);
            if (vItem) {
                vItem.note = '';
                this.markDirty();
                this.rerenderAllVisualOverlays();
                this.renderSidebar();
                this.updateMarkupSummary();
            }
            this.cancelNoteModal();
        }

        confirmNoteModal() {
            const input = document.getElementById('qms-pin-note-input');
            const pending = this.state.pendingNote;
            if (!pending || !input) return;
            const text = input.value.trim();

            if (pending.kind === 'markup-note' && pending.itemId) {
                const vItem = this.state.visualItems.find(v => v.id === pending.itemId);
                if (vItem) {
                    vItem.note = text;
                    this.markDirty();
                    this.rerenderAllVisualOverlays();
                    this.renderSidebar();
                    this.updateMarkupSummary();
                }
                this.cancelNoteModal();
                return;
            }

            if (!text) {
                input.focus();
                return;
            }

            if (pending.kind === 'pin-edit' && pending.itemId) {
                const vItem = this.state.visualItems.find(v => v.id === pending.itemId);
                if (vItem) vItem.text = text;
                const cItem = this.state.comments.find(c => c.id === pending.itemId);
                if (cItem) cItem.note = text;
                this.markDirty();
                this.rerenderAllVisualOverlays();
                this.renderSidebar();
                this.updateMarkupSummary();
                this.cancelNoteModal();
                return;
            }

            // Create new pinned note
            const id = 'v_' + Date.now() + '_' + Math.floor(Math.random() * 1000);
            this.state.visualItems.push({
                id,
                page: pending.pageNum,
                type: 'note',
                x: pending.xPct,
                y: pending.yPct,
                text
            });
            this.state.comments.push({
                id,
                page: pending.pageNum,
                quote: `Pinned on Page ${pending.pageNum}`,
                note: text
            });
            this.markDirty();
            this.renderPageVisualItems(pending.overlay, pending.pageNum);
            this.renderSidebar();
            this.updateMarkupSummary();
            this.cancelNoteModal();
        }

        openMarkupNoteEditor(id) {
            const it = this.state.visualItems.find(v => v.id === id);
            if (!it) return;
            const pageNum = Number(it.page || 1);
            if (it.type === 'note') {
                this.openNoteModal({
                    kind: 'pin-edit',
                    pageNum,
                    itemId: it.id,
                    initialText: it.text || ''
                });
                return;
            }
            let itemLabel = 'Markup';
            if (it.type === 'highlight') {
                itemLabel = (COLOR_META[it.color] || COLOR_META.yellow).label;
            } else if (it.type === 'strike') {
                itemLabel = 'Cross Out';
            } else if (it.type === 'pen') {
                itemLabel = 'Freehand Mark';
            }
            this.openNoteModal({
                kind: 'markup-note',
                pageNum,
                itemId: it.id,
                initialText: it.note || '',
                itemLabel
            });
        }

        // --- Pointer Events Drawing (Mouse + Touch + Stylus) ---
        bindVisualOverlayEvents(overlay, pageNum) {
            if (this.state.mode !== 'edit') return;
            overlay.style.cursor = 'crosshair';

            let dragging = false;
            let activePointerId = null;
            let startX = 0, startY = 0;
            let tempEl = null;
            let penPoints = [];

            const getRelPos = (e) => {
                const rect = overlay.getBoundingClientRect();
                return {
                    xPct: clamp(((e.clientX - rect.left) / rect.width) * 100, 0, 100),
                    yPct: clamp(((e.clientY - rect.top) / rect.height) * 100, 0, 100)
                };
            };

            const finishDrag = (e) => {
                if (!dragging || (activePointerId !== null && e.pointerId !== activePointerId)) return;
                dragging = false;
                if (activePointerId !== null && overlay.hasPointerCapture && overlay.hasPointerCapture(activePointerId)) {
                    try { overlay.releasePointerCapture(activePointerId); } catch (_) {}
                }
                activePointerId = null;

                const pos = getRelPos(e);
                const tool = this.state.visualTool;

                if (tempEl) {
                    tempEl.remove();
                    tempEl = null;
                }

                if (tool === 'pen') {
                    if (penPoints.length > 2) {
                        this.state.visualItems.push({
                            id: 'v_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
                            page: pageNum,
                            type: 'pen',
                            color: '#dc2626',
                            points: penPoints,
                            note: ''
                        });
                        this.markDirty();
                        this.renderSidebar();
                        this.updateMarkupSummary();
                    }
                    penPoints = [];
                    this.renderPageVisualItems(overlay, pageNum);
                    return;
                }

                const left = Math.min(startX, pos.xPct);
                const top = tool === 'strike' ? startY : Math.min(startY, pos.yPct);
                const width = Math.abs(pos.xPct - startX);
                const height = tool === 'strike' ? 0.45 : Math.abs(pos.yPct - startY);

                if (width < 0.8 && height < 0.8) return;

                const colorMap = {
                    'highlight-yellow': 'yellow',
                    'highlight-red': 'red',
                    'highlight-green': 'green'
                };
                const colorKey = colorMap[tool] || 'yellow';
                this.state.visualItems.push({
                    id: 'v_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
                    page: pageNum,
                    type: tool === 'strike' ? 'strike' : 'highlight',
                    color: tool === 'strike' ? 'red' : colorKey,
                    x: left,
                    y: top,
                    w: width,
                    h: height,
                    note: ''
                });
                this.markDirty();
                this.renderPageVisualItems(overlay, pageNum);
                this.renderSidebar();
                this.updateMarkupSummary();
            };

            overlay.addEventListener('pointerdown', (e) => {
                if (e.pointerType === 'mouse' && e.button !== 0) return;
                if (e.target !== overlay) return;
                e.preventDefault();

                const pos = getRelPos(e);
                const tool = this.state.visualTool;

                if (tool === 'note') {
                    this.openNoteModal({ kind: 'pin-create', overlay, pageNum, xPct: pos.xPct, yPct: pos.yPct });
                    return;
                }

                dragging = true;
                activePointerId = e.pointerId;
                startX = pos.xPct;
                startY = pos.yPct;
                if (overlay.setPointerCapture) {
                    try { overlay.setPointerCapture(e.pointerId); } catch (_) {}
                }

                if (tool === 'pen') {
                    penPoints = [[startX, startY]];
                    return;
                }

                tempEl = document.createElement('div');
                tempEl.className = 'qms-annot-rect';
                if (tool.startsWith('highlight-')) {
                    const key = tool.replace('highlight-', '');
                    const meta = COLOR_META[key] || COLOR_META.yellow;
                    tempEl.style.background = meta.bg;
                    tempEl.style.border = `1px dashed ${meta.border}`;
                } else if (tool === 'strike') {
                    tempEl.style.background = 'rgba(185, 28, 28, 0.9)';
                }
                overlay.appendChild(tempEl);
            });

            overlay.addEventListener('pointermove', (e) => {
                if (!dragging || (activePointerId !== null && e.pointerId !== activePointerId)) return;
                const pos = getRelPos(e);
                const tool = this.state.visualTool;
                if (tool === 'pen') {
                    penPoints.push([pos.xPct, pos.yPct]);
                    this.renderPageVisualItems(overlay, pageNum, penPoints);
                    return;
                }
                if (!tempEl) return;
                const left = Math.min(startX, pos.xPct);
                const top = Math.min(startY, pos.yPct);
                const width = Math.abs(pos.xPct - startX);
                const height = tool === 'strike' ? 0.45 : Math.abs(pos.yPct - startY);
                tempEl.style.left = left + '%';
                tempEl.style.top = (tool === 'strike' ? startY : top) + '%';
                tempEl.style.width = width + '%';
                tempEl.style.height = height + '%';
            });

            overlay.addEventListener('pointerup', finishDrag);
            overlay.addEventListener('pointercancel', finishDrag);
        }

        getOrderedVisualItems() {
            return [...this.state.visualItems].sort((a, b) => {
                const pa = Number(a.page || 1);
                const pb = Number(b.page || 1);
                if (pa !== pb) return pa - pb;
                const ya = a.type === 'pen' && Array.isArray(a.points) && a.points[0] ? a.points[0][1] : (a.y || 0);
                const yb = b.type === 'pen' && Array.isArray(b.points) && b.points[0] ? b.points[0][1] : (b.y || 0);
                return ya - yb;
            });
        }

        getItemDisplayNumber(id) {
            const ordered = this.getOrderedVisualItems();
            const idx = ordered.findIndex(v => v.id === id);
            return idx >= 0 ? idx + 1 : null;
        }

        renderPageVisualItems(overlay, pageNum, livePenPoints = null) {
            overlay.innerHTML = '';
            const items = this.state.visualItems.filter(it => Number(it.page) === Number(pageNum));
            const isEdit = this.state.mode === 'edit';

            // SVG layer for freehand pen strokes
            const penItems = items.filter(it => it.type === 'pen');
            if (penItems.length > 0 || (livePenPoints && livePenPoints.length > 1)) {
                const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
                svg.setAttribute('viewBox', '0 0 100 100');
                svg.setAttribute('preserveAspectRatio', 'none');
                svg.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;';
                const allStrokes = [...penItems.map(p => p.points), ...(livePenPoints ? [livePenPoints] : [])];
                allStrokes.forEach(pts => {
                    if (!pts || pts.length < 2) return;
                    const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
                    poly.setAttribute('fill', 'none');
                    poly.setAttribute('stroke', '#b91c1c');
                    poly.setAttribute('stroke-width', '0.45');
                    poly.setAttribute('stroke-linecap', 'round');
                    poly.setAttribute('stroke-linejoin', 'round');
                    poly.setAttribute('points', pts.map(p => `${p[0]},${p[1]}`).join(' '));
                    svg.appendChild(poly);
                });
                overlay.appendChild(svg);
            }

            items.forEach(it => {
                const num = this.getItemDisplayNumber(it.id);
                const noteText = (it.note || '').trim();

                if (it.type === 'highlight' || it.type === 'strike') {
                    const div = document.createElement('div');
                    div.id = 'qms-item-' + it.id;
                    div.className = 'qms-annot-rect' + (isEdit ? ' editable' : '');
                    div.style.left = it.x + '%';
                    div.style.top = it.y + '%';
                    div.style.width = it.w + '%';
                    div.style.height = (it.type === 'strike' ? 0.5 : it.h) + '%';

                    const baseLabel = it.type === 'strike'
                        ? 'Cross Out (Delete Line)'
                        : (COLOR_META[it.color] || COLOR_META.yellow).label;
                    if (it.type === 'strike') {
                        div.style.background = 'rgba(185, 28, 28, 0.92)';
                    } else {
                        const meta = COLOR_META[it.color] || COLOR_META.yellow;
                        div.style.background = meta.bg;
                        div.style.border = `1px solid ${meta.border}`;
                    }
                    div.title = `#${num} · ${baseLabel}` + (noteText ? ` — "${noteText}"` : (isEdit ? ' (Click to add note)' : ''));

                    // Show matching #N badge on any highlight/cross-out that has an attached note
                    if (noteText && num !== null) {
                        const tag = document.createElement('span');
                        tag.className = 'qms-annot-num-tag';
                        tag.textContent = '#' + num;
                        div.appendChild(tag);
                    }

                    if (isEdit) {
                        div.addEventListener('click', (e) => {
                            e.stopPropagation();
                            this.openMarkupNoteEditor(it.id);
                        });
                        const del = document.createElement('span');
                        del.className = 'qms-annot-del-btn';
                        del.innerHTML = '&times;';
                        del.title = 'Remove markup';
                        del.addEventListener('click', (e) => {
                            e.stopPropagation();
                            this.deleteVisualItem(it.id);
                        });
                        div.appendChild(del);
                    }
                    overlay.appendChild(div);
                } else if (it.type === 'pen' && Array.isArray(it.points) && it.points.length > 1) {
                    const xs = it.points.map(p => p[0]);
                    const ys = it.points.map(p => p[1]);
                    const minX = Math.min(...xs);
                    const minY = Math.min(...ys);
                    const w = Math.max(2, Math.max(...xs) - minX);
                    const h = Math.max(2, Math.max(...ys) - minY);

                    const penBox = document.createElement('div');
                    penBox.id = 'qms-item-' + it.id;
                    penBox.className = 'qms-annot-pen-box' + (isEdit ? ' editable' : '');
                    penBox.style.left = minX + '%';
                    penBox.style.top = minY + '%';
                    penBox.style.width = w + '%';
                    penBox.style.height = h + '%';
                    penBox.title = `#${num} · Freehand Mark` + (noteText ? ` — "${noteText}"` : (isEdit ? ' (Click to add note)' : ''));

                    if (noteText && num !== null) {
                        const tag = document.createElement('span');
                        tag.className = 'qms-annot-num-tag';
                        tag.textContent = '#' + num;
                        penBox.appendChild(tag);
                    }

                    if (isEdit) {
                        penBox.addEventListener('click', (e) => {
                            e.stopPropagation();
                            this.openMarkupNoteEditor(it.id);
                        });
                        const del = document.createElement('span');
                        del.className = 'qms-annot-del-btn';
                        del.innerHTML = '&times;';
                        del.title = 'Remove drawing';
                        del.addEventListener('click', (e) => {
                            e.stopPropagation();
                            this.deleteVisualItem(it.id);
                        });
                        penBox.appendChild(del);
                    }
                    overlay.appendChild(penBox);
                } else if (it.type === 'note') {
                    const box = document.createElement('div');
                    box.className = 'qms-annot-callout' + (isEdit ? ' editable' : '');
                    box.id = 'qms-item-' + it.id;
                    box.style.left = Math.min(68, it.x) + '%';
                    box.style.top = it.y + '%';
                    if (isEdit) box.title = 'Click to edit note';

                    if (num !== null) {
                        const badge = document.createElement('span');
                        badge.className = 'qms-annot-callout-badge';
                        badge.textContent = '#' + num;
                        box.appendChild(badge);
                    }
                    box.appendChild(document.createTextNode(it.text));

                    if (isEdit) {
                        box.addEventListener('click', (e) => {
                            e.stopPropagation();
                            this.openMarkupNoteEditor(it.id);
                        });
                        const del = document.createElement('span');
                        del.className = 'qms-annot-del-btn';
                        del.innerHTML = '&times;';
                        del.title = 'Delete pinned note';
                        del.addEventListener('click', (e) => {
                            e.stopPropagation();
                            this.deleteVisualItem(it.id);
                        });
                        box.appendChild(del);
                    }
                    overlay.appendChild(box);
                }
            });
        }

        deleteVisualItem(id) {
            this.state.visualItems = this.state.visualItems.filter(v => v.id !== id);
            this.state.comments = this.state.comments.filter(c => c.id !== id);
            this.markDirty();
            this.rerenderAllVisualOverlays();
            this.renderSidebar();
            this.updateMarkupSummary();
        }

        undoVisual() {
            if (this.state.visualItems.length === 0) return;
            const removed = this.state.visualItems.pop();
            if (removed) {
                this.state.comments = this.state.comments.filter(c => c.id !== removed.id);
                this.markDirty();
                this.rerenderAllVisualOverlays();
                this.renderSidebar();
                this.updateMarkupSummary();
                this.setStatus('Last markup undone — auto-saving...');
            }
        }

        clearVisual() {
            if (this.state.visualItems.length === 0) return;
            confirmAction('Clear all visual markups and pinned notes on this document?', () => {
                const pinnedIds = new Set(this.state.visualItems.filter(v => v.type === 'note').map(v => v.id));
                this.state.visualItems = [];
                this.state.comments = this.state.comments.filter(c => !pinnedIds.has(c.id));
                this.markDirty();
                this.rerenderAllVisualOverlays();
                this.renderSidebar();
                this.updateMarkupSummary();
            });
        }

        rerenderAllVisualOverlays() {
            document.querySelectorAll('#qms-ed-stage .qms-visual-overlay').forEach(ov => {
                this.renderPageVisualItems(ov, Number(ov.dataset.page));
            });
        }

        addGeneralNote() {
            const input = document.getElementById('qms-ed-general-note');
            if (!input) return;
            const text = input.value.trim();
            if (!text) return;
            this.state.comments.push({
                id: 'n_' + Date.now(),
                page: null,
                quote: '',
                note: text
            });
            input.value = '';
            this.markDirty();
            this.renderSidebar();
            this.updateMarkupSummary();
        }

        deleteGeneralNote(id) {
            this.state.comments = this.state.comments.filter(c => c.id !== id);
            this.markDirty();
            this.renderSidebar();
            this.updateMarkupSummary();
        }

        // --- Direct Stage Smooth Scrolling + Focus Ring Pulse ---
        scrollToItem(id, pageNum = null, cardEl = null) {
            if (window.innerWidth < 1024) {
                this.toggleMobileSidebar(false);
            }
            if (!this.state.showMarkups) {
                this.toggleMarkups();
            }

            document.querySelectorAll('#qms-ed-notes-list .qms-sidebar-card-active').forEach(el => {
                el.classList.remove('qms-sidebar-card-active');
            });
            if (cardEl) {
                cardEl.classList.add('qms-sidebar-card-active');
                setTimeout(() => cardEl.classList.remove('qms-sidebar-card-active'), 1800);
            }

            const stage = document.getElementById('qms-ed-stage');
            if (!stage) return;

            const target = document.getElementById('qms-item-' + id);
            if (target) {
                const stageRect = stage.getBoundingClientRect();
                const targetRect = target.getBoundingClientRect();

                const desiredTop = stage.scrollTop + (targetRect.top - stageRect.top) - (stage.clientHeight / 2) + (targetRect.height / 2);
                const desiredLeft = stage.scrollLeft + (targetRect.left - stageRect.left) - (stage.clientWidth / 2) + (targetRect.width / 2);

                stage.scrollTo({
                    top: Math.max(0, desiredTop),
                    left: Math.max(0, desiredLeft),
                    behavior: 'smooth'
                });

                if (pageNum) {
                    this.state.currentPage = Number(pageNum);
                    this.updatePageNav();
                }

                document.querySelectorAll('#qms-ed-stage .qms-item-pulse').forEach(el => {
                    el.classList.remove('qms-item-pulse');
                });
                void target.offsetWidth;
                target.classList.add('qms-item-pulse');
                setTimeout(() => target.classList.remove('qms-item-pulse'), 1900);
                return;
            }

            if (pageNum) {
                this.goToPage(pageNum);
            } else {
                this.setStatus('This is a general note that applies to the entire document.');
            }
        }

        getAnnotationStats() {
            let yellowCount = 0;
            let redCount = 0;
            let greenCount = 0;
            let strikeCount = 0;
            let pinCount = 0;
            let penCount = 0;

            for (const v of this.state.visualItems) {
                if (v.type === 'highlight') {
                    if (v.color === 'green') greenCount++;
                    else if (v.color === 'red') redCount++;
                    else yellowCount++;
                } else if (v.type === 'strike') {
                    strikeCount++;
                } else if (v.type === 'note') {
                    pinCount++;
                } else if (v.type === 'pen') {
                    penCount++;
                }
            }

            const pinnedIds = new Set(this.state.visualItems.filter(v => v.type === 'note').map(v => v.id));
            const generalCount = this.state.comments.filter(c => !pinnedIds.has(c.id)).length;

            // Green ('Approved / Keep') highlights alone do NOT block approval;
            // Yellow (Needs Revision), Red (Error/Remove), Cross Out, Draw, and Notes DO block approval.
            const blockingCount = yellowCount + redCount + strikeCount + pinCount + penCount + generalCount;
            const totalCount = blockingCount + greenCount;

            const issueParts = [];
            if (yellowCount) issueParts.push(`${yellowCount} Needs Revision`);
            if (redCount) issueParts.push(`${redCount} Error / Remove`);
            if (strikeCount) issueParts.push(`${strikeCount} Cross-Out${strikeCount === 1 ? '' : 's'}`);
            if (pinCount) issueParts.push(`${pinCount} Pinned Note${pinCount === 1 ? '' : 's'}`);
            if (penCount) issueParts.push(`${penCount} Drawing${penCount === 1 ? '' : 's'}`);
            if (generalCount) issueParts.push(`${generalCount} General Note${generalCount === 1 ? '' : 's'}`);

            const autoSummary = blockingCount > 0
                ? `Please address the attached page annotations (${issueParts.join(', ')}). Open "Annotations" to view the exact marked sections and instructions.`
                : '';

            return {
                blockingCount,
                approvedCount: greenCount,
                totalCount,
                yellowCount,
                redCount,
                strikeCount,
                pinCount,
                penCount,
                generalCount,
                autoSummary
            };
        }

        async proceedToRevision() {
            if (this.state.mode !== 'edit') return;
            if (this.state.hasUnsavedChanges || this.state.autoSaveTimer) {
                this.setStatus('Saving annotations before returning to review form...');
                const ok = await this.save(true);
                if (!ok) return;
            }
            const stats = this.getAnnotationStats();
            const cb = this.state.onProceedToRevision;
            await this.close();
            if (typeof cb === 'function') {
                cb(stats);
            }
        }

        updateMarkupSummary() {
            const el = document.getElementById('qms-ed-summary-msg');
            const stats = this.getAnnotationStats();
            if (el) {
                const hlCount = stats.yellowCount + stats.redCount + stats.approvedCount;
                const notedMarkups = this.state.visualItems.filter(v => v.type !== 'note' && (v.note || '').trim() !== '').length;
                const parts = [];
                if (hlCount) parts.push(`${hlCount} Highlight${hlCount === 1 ? '' : 's'}`);
                if (stats.strikeCount) parts.push(`${stats.strikeCount} Cross-Out${stats.strikeCount === 1 ? '' : 's'}`);
                if (stats.pinCount) parts.push(`${stats.pinCount} Pinned Note${stats.pinCount === 1 ? '' : 's'}`);
                if (stats.penCount) parts.push(`${stats.penCount} Drawing${stats.penCount === 1 ? '' : 's'}`);
                if (notedMarkups) parts.push(`${notedMarkups} Markup Note${notedMarkups === 1 ? '' : 's'}`);
                if (stats.generalCount) parts.push(`${stats.generalCount} General Note${stats.generalCount === 1 ? '' : 's'}`);
                el.textContent = parts.length > 0 ? parts.join(' · ') : 'No markups yet';
            }

            const proceedBtn = document.getElementById('qms-ed-proceed-revision-btn');
            if (proceedBtn) {
                const showProceed = this.state.mode === 'edit' && stats.blockingCount > 0 && typeof this.state.onProceedToRevision === 'function';
                proceedBtn.classList.toggle('hidden', !showProceed);
                proceedBtn.classList.toggle('inline-flex', showProceed);
            }
        }

        renderSidebar() {
            const list = document.getElementById('qms-ed-notes-list');
            const badge = document.getElementById('qms-ed-notes-count');
            const isEdit = this.state.mode === 'edit';
            if (!list) return;

            const orderedVisuals = this.getOrderedVisualItems();
            const pinnedIds = new Set(orderedVisuals.filter(v => v.type === 'note').map(v => v.id));
            const generalNotes = this.state.comments.filter(c => !pinnedIds.has(c.id));
            const totalItems = orderedVisuals.length + generalNotes.length;

            if (badge) badge.textContent = String(totalItems);
            const mobileBadge = document.getElementById('qms-ed-mobile-notes-count');
            if (mobileBadge) mobileBadge.textContent = String(totalItems);

            const latestRemarks = this.state.doc && this.state.doc.latest_remarks ? this.state.doc.latest_remarks : '';
            let html = '';

            if (latestRemarks) {
                html += `
                    <div class="p-2.5 rounded-lg bg-red-50 border border-red-200 text-red-900">
                        <div class="text-[10px] font-bold uppercase text-[#800000] mb-1"><i class="fas fa-comment-dots mr-1"></i> Overall Review Remarks</div>
                        <p class="leading-relaxed">${esc(latestRemarks)}</p>
                    </div>
                `;
            }

            if (totalItems === 0) {
                html += `
                    <div class="text-center py-8 px-3 text-gray-400 space-y-1.5">
                        <i class="fas fa-highlighter text-xl text-gray-300 block"></i>
                        <p class="font-semibold text-gray-500">${isEdit ? 'No markups yet' : 'No reviewer annotations'}</p>
                        <p class="text-[11px] leading-snug">${isEdit ? 'Choose a tool above and drag on the page. Everything auto-saves and you can add an optional note to any markup.' : 'No highlights or notes have been attached to this document.'}</p>
                    </div>
                `;
                list.innerHTML = html;
                return;
            }

            if (orderedVisuals.length > 0) {
                html += `<div class="text-[10px] font-bold uppercase tracking-wider text-gray-400 pt-1">Page Markups (Click to Jump)</div>`;
                html += orderedVisuals.map((it, idx) => {
                    const num = idx + 1;
                    const pageNum = Number(it.page || 1);
                    let pillHtml = '';
                    const noteText = it.type === 'note' ? (it.text || '').trim() : (it.note || '').trim();

                    if (it.type === 'highlight') {
                        const meta = COLOR_META[it.color] || COLOR_META.yellow;
                        pillHtml = `<span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold" style="background:${meta.badgeBg};color:${meta.badgeText};border:1px solid ${meta.badgeBorder};"><span class="w-2 h-2 rounded-xs inline-block" style="background:${meta.swatch};border:1px solid ${meta.badgeBorder};"></span>${esc(meta.label)}</span>`;
                    } else if (it.type === 'strike') {
                        pillHtml = `<span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-red-50 text-red-800 border border-red-300"><i class="fas fa-strikethrough text-[9px]"></i> Cross Out</span>`;
                    } else if (it.type === 'pen') {
                        pillHtml = `<span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-red-50 text-red-800 border border-red-200"><i class="fas fa-pen text-[9px]"></i> Freehand</span>`;
                    } else if (it.type === 'note') {
                        pillHtml = `<span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-300"><i class="fas fa-thumbtack text-[9px]"></i> Pinned Note</span>`;
                    }

                    const noteBodyHtml = noteText
                        ? `<p class="mt-1.5 text-gray-800 font-semibold leading-snug whitespace-pre-wrap bg-amber-50/70 border border-amber-200/80 rounded px-2 py-1.5">${esc(noteText)}</p>`
                        : '';

                    // Optional "+ Add note" / "Edit note" trigger on EVERY markup for QMO Admin
                    const noteActionHtml = isEdit
                        ? `<div class="mt-1.5 flex items-center justify-end">
                               <button type="button" onclick="event.stopPropagation(); QmsDocEditor.openMarkupNoteEditor('${esc(it.id)}')" class="text-[10px] font-bold text-[#800000] hover:underline inline-flex items-center gap-1">
                                   <i class="fas ${noteText ? 'fa-edit' : 'fa-comment-medical'} text-[9px]"></i>
                                   ${noteText ? 'Edit note' : '+ Add note'}
                               </button>
                           </div>`
                        : '';

                    const delBtn = isEdit
                        ? `<button type="button" onclick="event.stopPropagation(); QmsDocEditor.deleteVisualItem('${esc(it.id)}')" class="text-gray-400 hover:text-red-600 p-0.5" title="Remove markup"><i class="fas fa-times text-[11px]"></i></button>`
                        : '';

                    return `
                        <div class="p-2.5 rounded-lg bg-white border border-gray-200 hover:border-[#800000] hover:bg-amber-50/40 transition cursor-pointer shadow-2xs" onclick="QmsDocEditor.scrollToItem('${esc(it.id)}', ${pageNum}, this)">
                            <div class="flex items-center justify-between gap-1.5">
                                <div class="flex flex-wrap items-center gap-1.5 min-w-0">
                                    <span class="inline-flex items-center justify-center px-1.5 py-0.5 rounded-full bg-[#800000] text-white text-[10px] font-bold">#${num}</span>
                                    <span class="text-[10px] font-bold px-1.5 py-0.5 rounded bg-gray-100 text-gray-700 border border-gray-200">Page ${pageNum}</span>
                                    ${pillHtml}
                                </div>
                                <div class="flex items-center gap-1 flex-shrink-0">${delBtn}</div>
                            </div>
                            ${noteBodyHtml}
                            ${noteActionHtml}
                        </div>
                    `;
                }).join('');
            }

            if (generalNotes.length > 0) {
                html += `<div class="text-[10px] font-bold uppercase tracking-wider text-gray-400 pt-2">General Document Notes</div>`;
                html += generalNotes.map((c) => `
                    <div class="p-2.5 rounded-lg bg-amber-50/70 border border-amber-200 transition">
                        <div class="flex items-center justify-between gap-2 mb-1">
                            <span class="inline-flex items-center gap-1 text-[10px] font-bold text-amber-900"><i class="fas fa-sticky-note text-[9px]"></i> General Note</span>
                            ${isEdit ? `<button type="button" onclick="QmsDocEditor.deleteGeneralNote('${esc(c.id)}')" class="text-gray-400 hover:text-red-600 p-0.5" title="Delete note"><i class="fas fa-times text-[11px]"></i></button>` : ''}
                        </div>
                        <p class="text-gray-800 font-semibold leading-snug whitespace-pre-wrap">${esc(c.note)}</p>
                    </div>
                `).join('');
            }

            list.innerHTML = html;
        }

        // --- Save & Auto-Save with In-Flight Queueing ---
        async save(isAuto = false) {
            if (this.state.mode !== 'edit') return true;
            if (this.state.autoSaveTimer) {
                clearTimeout(this.state.autoSaveTimer);
                this.state.autoSaveTimer = null;
            }
            if (this.state.isSaving) {
                this.state.pendingResave = true;
                return true;
            }

            const btn = document.getElementById('qms-ed-save-btn');
            const defaultBtnHtml = '<i class="fas fa-save"></i> <span>Save</span>';
            this.state.isSaving = true;
            this.state.pendingResave = false;
            this.state.saveFailed = false;
            this.updateSaveBadge('saving');
            if (btn && !isAuto) {
                btn.disabled = true;
                btn.innerHTML = '<i class="fas fa-spinner fa-spin"></i> <span>Saving...</span>';
            }

            const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
            const timeoutId = controller ? setTimeout(() => controller.abort(), 30000) : null;
            let succeeded = false;

            try {
                const payload = {
                    document_id: this.state.documentId,
                    edited_html: null,
                    annotations_json: JSON.stringify({
                        comments: this.state.comments,
                        visualItems: this.state.visualItems
                    }),
                    editor_mode: 'visual'
                };

                const res = await fetch('../../api/document_editor_api.php?action=save', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                    signal: controller ? controller.signal : undefined
                });
                const rawText = await res.text();
                let data = null;
                try {
                    data = JSON.parse(rawText);
                } catch (parseErr) {
                    throw new Error(`Server returned an unexpected response (HTTP ${res.status}).`);
                }
                if (!res.ok || !data || !data.success) {
                    throw new Error((data && data.error) ? data.error : `Failed to save annotations (HTTP ${res.status}).`);
                }

                succeeded = true;
                if (!this.state.pendingResave) {
                    this.state.hasUnsavedChanges = false;
                    this.state.annotation = data.cleared ? null : {
                        ...(this.state.annotation || {}),
                        edited_html: null,
                        editor_mode: 'visual',
                        updated_at: data.updated_at
                    };

                    const timeStr = formatShortTime();
                    const badgeLabel = data.cleared
                        ? 'Cleared'
                        : (isAuto ? `Auto-saved ${timeStr}` : `Saved ${timeStr}`);
                    this.updateSaveBadge('saved', badgeLabel);
                    this.setStatus(data.cleared
                        ? 'All annotations cleared and synced.'
                        : `${isAuto ? 'Auto-saved' : 'Saved'} at ${timeStr}. Unit/Dean will see these exact annotations.`
                    );
                }

                if (this.state.onSavedCallback) {
                    try {
                        this.state.onSavedCallback({ ...data, ...this.getAnnotationStats() });
                    } catch (cbErr) {
                        console.error('onSavedCallback error:', cbErr);
                    }
                }
            } catch (err) {
                succeeded = false;
                this.state.saveFailed = true;
                this.state.hasUnsavedChanges = true;
                const msg = err && err.name === 'AbortError'
                    ? 'Save request timed out. Click Retry to save again.'
                    : (err && err.message ? err.message : 'Unable to save annotations.');
                this.updateSaveBadge('error');
                this.setStatus('Save failed: ' + msg);
                if (!isAuto) {
                    alert('Error saving annotations: ' + msg);
                }
            } finally {
                if (timeoutId) clearTimeout(timeoutId);
                this.state.isSaving = false;
                if (btn) {
                    btn.disabled = false;
                    btn.innerHTML = defaultBtnHtml;
                }
            }

            // If user made another edit while the save was in flight, immediately flush one follow-up save
            if (this.state.pendingResave) {
                this.state.pendingResave = false;
                return this.save(true);
            }
            return succeeded;
        }

        setStatus(msg) {
            const el = document.getElementById('qms-ed-status-text');
            if (el) el.textContent = msg;
        }
    }

    window.QmsDocEditor = new QmsDocEditorController();
    window.openDocumentEditor = function(documentId, mode = 'view', onSaved = null, options = null) {
        window.QmsDocEditor.open(documentId, mode, onSaved, options);
    };
})();
