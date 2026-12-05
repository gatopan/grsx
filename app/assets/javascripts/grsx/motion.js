/**
 * GRSX Motion Runtime
 * Handles reveal-on-scroll animations based on data-grsx-anim attributes.
 */
;(function() {
  "use strict"

  function initMotion() {
    const elements = document.querySelectorAll("[data-grsx-anim]");
    
    const observer = new IntersectionObserver((entries) => {
      entries.forEach(entry => {
        if (entry.isIntersecting) {
          const el = entry.target;
          
          // Apply custom timing if present
          if (el.dataset.grsxDuration) {
            el.style.transitionDuration = `${el.dataset.grsxDuration}s`;
          }
          if (el.dataset.grsxDelay) {
            el.style.transitionDelay = `${el.dataset.grsxDelay}s`;
          }
          
          el.classList.add("grsx-appear");
          
          // Once it has appeared, we can stop observing if it's not a repeat animation
          observer.unobserve(el);
        }
      });
    }, {
      threshold: 0.1, // Trigger when 10% is visible
      rootMargin: "0px 0px -50px 0px" // Slight offset for better feel
    });

    elements.forEach(el => observer.observe(el));
  }

  // Run on load and after turbo-renders
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initMotion);
  } else {
    initMotion();
  }

  document.addEventListener("turbo:load", initMotion);
  
  // Expose for IDE re-init
  window.GrsxMotion = { init: initMotion };
})();
