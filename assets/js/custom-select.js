// Override HTMLSelectElement value setter to sync custom selects when changed via JS
(function() {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    if (descriptor && descriptor.set) {
        const originalSetter = descriptor.set;
        const originalGetter = descriptor.get;
        Object.defineProperty(HTMLSelectElement.prototype, 'value', {
            get: function() {
                return originalGetter.call(this);
            },
            set: function(val) {
                originalSetter.call(this, val);
                if (typeof this.rebuildCustomOptions === 'function') {
                    this.rebuildCustomOptions();
                }
            },
        });
    }
})();

// Inject custom style rule for custom select hover options
(function() {
    if (document.getElementById('custom-select-hover-style')) return;
    const style = document.createElement('style');
    style.id = 'custom-select-hover-style';
    style.textContent = `
        .custom-select-container div button:hover,
        .custom-select-menu button:hover {
            background-color: #800000 !important;
            color: #ffffff !important;
        }
        .custom-select-container div button:hover i,
        .custom-select-menu button:hover i {
            color: #ffffff !important;
        }
    `;
    document.head.appendChild(style);
})();

function initCustomSelects() {
    // Find all select elements that haven't been customized yet
    const selects = document.querySelectorAll('select:not([data-custom-select="true"])');
    
    selects.forEach(select => {
        // Skip hidden or structural selects if necessary
        if (select.classList.contains('no-custom') || select.style.display === 'none' || select.id === 'genderSelect' || select.classList.contains('no-custom-select')) {
            return;
        }

        // Mark select as customized
        select.setAttribute('data-custom-select', 'true');

        // Capture properties of original select
        const isDisabled = select.disabled;
        const selectId = select.id;
        const selectClasses = select.className;

        // Create container wrapper
        const container = document.createElement('div');
        container.className = 'relative custom-select-container';
        
        let hasWidthClass = false;
        if (selectClasses) {
            const classesList = selectClasses.split(/\s+/);
            classesList.forEach(cls => {
                if (cls.startsWith('w-') || cls.includes(':w-')) {
                    container.classList.add(cls);
                    hasWidthClass = true;
                }
            });
        }
        
        if (!hasWidthClass) {
            container.classList.add('w-full');
        }

        if (selectId) {
            container.id = `custom-container-${selectId}`;
        }

        // Hide original select visually but keep it accessible for form submissions/val fetches
        select.style.position = 'absolute';
        select.style.width = '0px';
        select.style.height = '0px';
        select.style.opacity = '0';
        select.style.pointerEvents = 'none';
        select.style.zIndex = '-1';

        // Insert container in the DOM right after the select
        select.parentNode.insertBefore(container, select.nextSibling);
        container.appendChild(select); // Move select inside container

        // Create Trigger Button (consistent, properly sized across all pages)
        const trigger = document.createElement('button');
        trigger.type = 'button';
        trigger.disabled = isDisabled;
        // Apply consistent sizing and styles
        trigger.className = `custom-select-trigger w-full min-h-[42px] flex items-center justify-between gap-2 px-3.5 py-2.5 bg-white border border-gray-300 rounded-lg text-left text-sm text-gray-800 shadow-sm focus:outline-none focus:ring-2 focus:ring-[#800000] focus:border-transparent transition-all duration-200 ${isDisabled ? 'opacity-50 cursor-not-allowed bg-gray-50' : 'cursor-pointer hover:border-gray-400'}`;
        
        const labelSpan = document.createElement('span');
        labelSpan.className = 'custom-select-label truncate font-medium leading-snug';
        
        const arrowIcon = document.createElement('i');
        arrowIcon.className = 'fas fa-chevron-down text-gray-500 text-xs flex-shrink-0 transition-transform duration-200';
        
        trigger.appendChild(labelSpan);
        trigger.appendChild(arrowIcon);
        container.appendChild(trigger);

        // Create Options Menu Panel (portaled to document.body while open so parent overflow never clips it)
        const menu = document.createElement('div');
        menu.className = 'custom-select-menu fixed z-[99990] bg-white border border-gray-200 rounded-xl shadow-xl opacity-0 invisible pointer-events-none transition-opacity duration-150 ease-out overflow-y-auto';
        menu.style.display = 'none';
        
        const optionsList = document.createElement('div');
        optionsList.className = 'py-1.5';
        menu.appendChild(optionsList);
        container.appendChild(menu);

        // Function to rebuild options list dynamically when original select changes
        function rebuildOptions() {
            optionsList.innerHTML = '';
            const options = select.querySelectorAll('option');
            
            // Set initial label
            let selectedOption = select.querySelector('option[selected]') || options[0];
            if (select.value) {
                const found = Array.from(options).find(opt => opt.value === select.value);
                if (found) selectedOption = found;
            }
            const labelText = selectedOption ? selectedOption.textContent.trim() : 'Select...';
            labelSpan.textContent = labelText;
            trigger.title = labelText;

            options.forEach(opt => {
                const optButton = document.createElement('button');
                optButton.type = 'button';
                optButton.className = 'w-full text-left px-3.5 py-2.5 text-sm text-gray-700 hover:bg-[#800000] hover:text-white transition-colors focus:outline-none font-medium flex items-start justify-between gap-2.5';
                const optText = document.createElement('span');
                optText.className = 'whitespace-normal break-words leading-snug text-left flex-1';
                optText.textContent = opt.textContent.trim();
                optButton.appendChild(optText);
                
                // Active mark
                if (opt.value === select.value) {
                    optButton.classList.add('bg-red-50/70', 'text-[#800000]', 'font-semibold');
                    const checkIcon = document.createElement('i');
                    checkIcon.className = 'fas fa-check text-xs flex-shrink-0 mt-0.5';
                    optButton.appendChild(checkIcon);
                }

                optButton.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    
                    // Update value
                    select.value = opt.value;
                    labelSpan.textContent = opt.textContent.trim();
                    trigger.title = opt.textContent.trim();
                    
                    // Dispatch change event to trigger filters/scripts
                    select.dispatchEvent(new Event('change', { bubbles: true }));
                    
                    closeMenu();
                });

                optionsList.appendChild(optButton);
            });
        }

        // Expose rebuild function on native select element for JS value updates
        select.rebuildCustomOptions = rebuildOptions;

        // Initialize options list
        rebuildOptions();

        // Observe option additions/deletions on the original select
        const observer = new MutationObserver(() => {
            rebuildOptions();
        });
        observer.observe(select, { childList: true, characterData: true, subtree: true });

        // Menu Toggle Operations
        let isMenuOpen = false;

        function positionMenu() {
            const rect = trigger.getBoundingClientRect();
            const vw = window.innerWidth;
            const vh = window.innerHeight;
            const margin = 12;

            // Ensure menu is at least as wide as trigger, and wide enough to read filter options comfortably
            const desiredMinW = Math.min(Math.max(rect.width, 210), vw - margin * 2);
            const desiredMaxW = Math.min(Math.max(rect.width, 340), vw - margin * 2);

            menu.style.minWidth = desiredMinW + 'px';
            menu.style.maxWidth = desiredMaxW + 'px';
            menu.style.width = 'max-content';

            // Measure natural menu dimensions
            const menuW = Math.min(Math.max(menu.offsetWidth, desiredMinW), desiredMaxW);
            menu.style.width = menuW + 'px';

            // Horizontal position clamped cleanly inside viewport
            let left = rect.left;
            if (left + menuW > vw - margin) {
                left = vw - margin - menuW;
            }
            left = Math.max(margin, left);

            // Vertical position (open downward by default, flip upward if near bottom)
            const spaceBelow = vh - rect.bottom - margin;
            const spaceAbove = rect.top - margin;
            const openUpward = spaceBelow < 180 && spaceAbove > spaceBelow;
            const maxH = Math.max(120, Math.min(280, (openUpward ? spaceAbove : spaceBelow) - 8));
            menu.style.maxHeight = maxH + 'px';

            const renderedH = Math.min(menu.scrollHeight + 2, maxH);
            const top = openUpward
                ? Math.max(margin, rect.top - renderedH - 6)
                : Math.min(vh - margin - renderedH, rect.bottom + 6);

            menu.style.left = Math.round(left) + 'px';
            menu.style.top = Math.round(top) + 'px';
        }

        function handleViewportChange(e) {
            if (!isMenuOpen) return;
            if (e && e.type === 'scroll' && e.target && (e.target === menu || menu.contains(e.target))) {
                return;
            }
            closeMenu();
        }

        function handleKeyDown(e) {
            if (isMenuOpen && e.key === 'Escape') {
                closeMenu();
            }
        }

        function openMenu() {
            // Close other open custom selects
            document.querySelectorAll('.custom-select-container').forEach(c => {
                if (c !== container && c.closeCustomMenu) {
                    c.closeCustomMenu();
                }
            });

            // Portal to document.body while open so overflow-hidden cards/filters never clip options
            if (menu.parentNode !== document.body) {
                document.body.appendChild(menu);
            }
            menu.style.display = 'block';
            positionMenu();

            menu.classList.remove('opacity-0', 'invisible', 'pointer-events-none');
            menu.classList.add('opacity-100', 'visible', 'pointer-events-auto');
            arrowIcon.classList.add('rotate-180');
            isMenuOpen = true;

            window.addEventListener('resize', handleViewportChange);
            window.addEventListener('scroll', handleViewportChange, true);
            document.addEventListener('keydown', handleKeyDown);
        }

        function closeMenu() {
            if (!isMenuOpen && menu.style.display === 'none') return;
            menu.classList.remove('opacity-100', 'visible', 'pointer-events-auto');
            menu.classList.add('opacity-0', 'invisible', 'pointer-events-none');
            menu.style.display = 'none';
            arrowIcon.classList.remove('rotate-180');
            isMenuOpen = false;

            window.removeEventListener('resize', handleViewportChange);
            window.removeEventListener('scroll', handleViewportChange, true);
            document.removeEventListener('keydown', handleKeyDown);

            // Return menu into container if still in DOM (prevents orphans on PJAX swaps)
            if (container.isConnected && menu.parentNode !== container) {
                container.appendChild(menu);
            } else if (!container.isConnected && menu.parentNode === document.body) {
                menu.remove();
            }
        }

        // Expose close method on container so other selects can close it
        container.closeCustomMenu = closeMenu;

        trigger.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (isMenuOpen) {
                closeMenu();
            } else {
                openMenu();
            }
        });

        // Close on click outside
        document.addEventListener('click', (e) => {
            if (isMenuOpen && !container.contains(e.target) && !menu.contains(e.target)) {
                closeMenu();
            }
        });

        // Monitor disabled changes on original select
        const disabledObserver = new MutationObserver(() => {
            trigger.disabled = select.disabled;
            if (select.disabled) {
                trigger.classList.add('opacity-50', 'cursor-not-allowed');
                trigger.classList.remove('cursor-pointer', 'hover:border-gray-300');
                closeMenu();
            } else {
                trigger.classList.remove('opacity-50', 'cursor-not-allowed');
                trigger.classList.add('cursor-pointer', 'hover:border-gray-300');
            }
        });
        disabledObserver.observe(select, { attributes: true, attributeFilter: ['disabled'] });
    });
}

// Automatically bind custom selects on load and watch for dynamically injected selects (e.g. modals/chat)
function setupCustomSelectObserver() {
    initCustomSelects();
    if (!document.body || window.__uaCustomSelectObserverAttached) return;
    window.__uaCustomSelectObserverAttached = true;
    let timer = null;
    const bodyObserver = new MutationObserver(() => {
        if (timer) return;
        timer = setTimeout(() => {
            timer = null;
            initCustomSelects();
        }, 60);
    });
    bodyObserver.observe(document.body, { childList: true, subtree: true });
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', setupCustomSelectObserver);
} else {
    setupCustomSelectObserver();
}
