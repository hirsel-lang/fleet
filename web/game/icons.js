// The HUD's one icon set: inline SVG on a 24-unit grid, drawn in a single 1.75 stroke with round
// caps and joins, coloured by currentColor. Every HUD control draws its glyph from here.

const SVG = 'http://www.w3.org/2000/svg';

// Each icon is a list of path data; a leading '*' marks a filled shape (dots).
const PATHS = {
  port: ['M15 20v-8a5 5 0 0 0-5-5H4', 'M7.5 3.5 4 7l3.5 3.5'],
  stbd: ['M9 20v-8a5 5 0 0 1 5-5h6', 'M16.5 3.5 20 7l-3.5 3.5'],
  ease: ['M5 4.5h14', 'M6 10l6 6.5 6-6.5', 'M12 8.5v8'],
  haul: ['M5 19.5h14', 'M6 14l6-6.5 6 6.5', 'M12 15.5v-8'],
  anchor: ['M12 7.5V20.5', 'M8.5 10.5h7', 'M4.5 14a7.5 7.5 0 0 0 15 0', 'M3 15.5 4.5 14 6 15.5', 'M18 15.5l1.5-1.5 1.5 1.5',
    'M12 7.5a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5z'],
  moor: ['M7 20.5h10', 'M8.5 20.5V11h7v9.5', 'M7 11h10', 'M8.5 11a3.5 3 0 0 1 7 0', 'M3.5 15.5c2 1.6 3.6 1.6 5 0', 'M15.5 15.5c1.4 1.6 3 1.6 5 0'],
  desk: ['M4.5 4.5h15a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 15V6a1.5 1.5 0 0 1 1.5-1.5z', 'M9 20.5h6', 'M12 16.5v4'],
  glass: ['M3.5 15.2 15 9.4l1.8 3.6-11.5 5.8z', 'M15.6 8.4l3.6-1.8 2 4-3.6 1.8', 'M9.5 16.5 8 21', 'M11 15.8l3 4.7'],
  horn: ['M3.5 10v4h3l6 4.5v-13L6.5 10z', 'M16 9.2a4 4 0 0 1 0 5.6', 'M18.6 6.6a7.6 7.6 0 0 1 0 10.8'],
  more: ['*M6 13.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z', '*M12 13.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z', '*M18 13.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z'],
  wheel: ['M12 18a6 6 0 1 0 0-12 6 6 0 0 0 0 12z', 'M12 2.5v19', 'M2.5 12h19', 'M5.3 5.3l13.4 13.4', 'M18.7 5.3 5.3 18.7',
    '*M12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4z'],
  keyboard: ['M4 6.5h16a1.5 1.5 0 0 1 1.5 1.5v8a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 16V8A1.5 1.5 0 0 1 4 6.5z', 'M6 10h.01', 'M9.3 10h.01',
    'M12.6 10h.01', 'M15.9 10h.01', 'M18 10h.01', 'M8 14h8'],
  close: ['M6.5 6.5l11 11', 'M17.5 6.5l-11 11'],
  course: ['M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17z', '*M12 14a2 2 0 1 0 0-4 2 2 0 0 0 0 4z'],
  // Points up; the HUD rotates it to the way the wind blows.
  wind: ['M12 20V5', 'M7 10l5-5 5 5'],
  gear: ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
    'M19.4 13.6a7.7 7.7 0 0 0 0-3.2l2-1.5-2-3.4-2.3.9a7.5 7.5 0 0 0-2.8-1.6L14 2.5h-4l-.3 2.3a7.5 7.5 0 0 0-2.8 1.6l-2.3-.9-2 3.4 2 1.5a7.7 7.7 0 0 0 0 3.2l-2 1.5 2 3.4 2.3-.9a7.5 7.5 0 0 0 2.8 1.6l.3 2.3h4l.3-2.3a7.5 7.5 0 0 0 2.8-1.6l2.3.9 2-3.4z'],
};

export function icon(name, cls = 'ic') {
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  svg.setAttribute('class', cls);
  for (const d of PATHS[name]) {
    const p = document.createElementNS(SVG, 'path');
    if (d[0] === '*') { p.setAttribute('d', d.slice(1)); p.setAttribute('fill', 'currentColor'); p.setAttribute('stroke', 'none'); }
    else p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}
