/**
 * The 30/60/90-day progress report as a PDF: a cover with the weight goal, highlights, habits as rings, weekly
 * charts, week by week, and the readings. Numbers are grouped by where they came from (typed by the member,
 * counted by the phone, checked against a report) and are never blended or interpreted: highlights state
 * facts ("lower", "highest"), never "good" or "bad", and nothing is a diagnosis.
 *
 * Headlines use the app's sport face (assets/fonts); everything else the built-in PDF fonts. Those have no
 * true minus sign (it prints as a quote mark), so a fall is written with the en dash.
 */
const fs = require('node:fs');
const path = require('node:path');
const PDFDocument = require('pdfkit');
const { KINDS } = require('../models/measurement.model');
const { addDays } = require('../controllers/validate');

const GREEN = '#1a8f40';
const BRIGHT = '#3ddc68';
const DARK = '#0b1a11';
const INK = '#14201a';
const MUTED = '#66756c';
const SOFT = '#f3f7f4';
const LINE = '#dfe7e2';
const TRACK = '#e3ebe6';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const REGULAR = 'Helvetica';
const BOLD = 'Helvetica-Bold';
const ITALIC = 'Helvetica-Oblique';
const DISPLAY_FILE = path.join(__dirname, '../assets/fonts/Exo2_900Black.ttf');
const HAS_DISPLAY = fs.existsSync(DISPLAY_FILE);
const DISPLAY = HAS_DISPLAY ? 'Display' : BOLD;
// One colour for each thing counted, the same as in the app.
const BLUE = '#0ea5e9';
const AMBER = '#f59e0b';
const ROSE = '#f43f5e';
const VIOLET = '#8b5cf6';
const TEAL = '#14b8a6';
const GOALS = { lose: 'Lose weight', gain: 'Gain weight', maintain: 'Keep weight steady' };

const LEFT = 40;
const TOP = 44;

/** 2026-11-09 -> "9 Nov 2026", or "9 Nov" without the year. */
const dayText = (d, year = true) => {
  const [y, m, day] = d.split('-').map(Number);
  return `${day} ${MONTHS[m - 1]}${year ? ` ${y}` : ''}`;
};
const round1 = (n) => Math.round(n * 10) / 10;
const number = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const kg = (n) => (n == null ? '–' : `${n} kg`);
const signed = (n, unit) => (n == null ? '–' : `${n > 0 ? '+' : n < 0 ? '–' : ''}${Math.abs(n)} ${unit}`);
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** "128/82 mmHg", "5.6 %" and so on. */
const readingValue = (m) => `${m.kind === 'bp' ? `${m.value}/${m.value2}` : m.value} ${m.unit}`;
const readingName = (m) => `${KINDS[m.kind].label}${m.context ? ` (${m.context.replace('_', ' ')})` : ''}`;

function render(data) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4', bufferPages: true, margins: { top: TOP, bottom: 50, left: LEFT, right: LEFT },
      info: { Title: `Day ${data.days} progress report`, Author: 'L5 Fitness' },
    });
    if (HAS_DISPLAY) doc.registerFont('Display', DISPLAY_FILE);
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const width = doc.page.width - LEFT * 2;
    const right = LEFT + width;
    const bottom = doc.page.height - 56;
    let y = 0;

    // ── Small tools ───────────────────────────────────────────────────────────────────────────
    /** One line of text at a place. It never wraps or moves to another page by itself. */
    const put = (text, x, at, { size = 10, font = REGULAR, color = INK, w, align = 'left', spacing = 0 } = {}) => {
      doc.font(font).fontSize(size).fillColor(color);
      const textWidth = doc.widthOfString(text, { characterSpacing: spacing });
      const offset = w && align === 'center' ? (w - textWidth) / 2 : w && align === 'right' ? w - textWidth : 0;
      doc.text(text, x + offset, at, { lineBreak: false, characterSpacing: spacing });
    };
    const box = (x, at, w, h, color = SOFT, radius = 8) => doc.roundedRect(x, at, w, h, radius).fill(color);
    const bar = (x, at, w, share, h = 6) => {
      box(x, at, w, h, TRACK, h / 2);
      if (share > 0) box(x, at, Math.max(h, w * Math.min(1, share)), h, BRIGHT, h / 2);
    };
    /** A ring filled clockwise from the top by `share` (0 to 1). */
    const ring = (cx, cy, r, share, { color = BRIGHT, track = TRACK, thick = 8 } = {}) => {
      doc.save().circle(cx, cy, r).lineWidth(thick).strokeColor(track).stroke().restore();
      const part = Math.max(0, Math.min(1, share ?? 0));
      if (part <= 0) return;
      doc.save().lineWidth(thick).lineCap('round').strokeColor(color);
      if (part >= 0.999) doc.circle(cx, cy, r).stroke();
      else {
        const angle = part * Math.PI * 2 - Math.PI / 2;
        doc.path(`M ${cx} ${cy - r} A ${r} ${r} 0 ${part > 0.5 ? 1 : 0} 1 ${cx + r * Math.cos(angle)} ${cy + r * Math.sin(angle)}`).stroke();
      }
      doc.restore();
    };
    /** The largest size, no bigger than `size`, at which `text` fits in `w`. */
    const fit = (text, w, size, font) => {
      let out = size;
      doc.font(font);
      while (out > 7 && doc.fontSize(out).widthOfString(text) > w) out -= 0.5;
      return out;
    };
    const newPage = () => {
      doc.addPage();
      y = TOP;
    };
    /** Starts a new page when `height` does not fit on this one. */
    const ensure = (height) => {
      if (y + height > bottom) newPage();
    };
    /** A section title. `keep` is how much of the section must fit under it on the same page. */
    const heading = (text, keep = 60) => {
      ensure(34 + keep);
      box(LEFT, y + 1, 4, 14, GREEN, 2);
      put(text, LEFT + 12, y, { size: 14, font: DISPLAY });
      y += 28;
    };
    /** Longer text, wrapped to the page width. */
    const paragraph = (text, { size = 10, font = REGULAR, color = INK } = {}) => {
      doc.font(font).fontSize(size);
      const h = doc.heightOfString(text, { width });
      ensure(h);
      doc.fillColor(color).text(text, LEFT, y, { width });
      y += h + 4;
    };

    const w = data.weight;
    const { habits, waist, wellbeing } = data;
    const total = data.dayNumber;

    // ── Cover: who, when, and the weight goal at a glance ─────────────────────────────────────
    const COVER = 262;
    const shade = doc.linearGradient(0, 0, doc.page.width, COVER);
    shade.stop(0, '#0d2417').stop(1, '#050a07');
    doc.rect(0, 0, doc.page.width, COVER).fill(shade);
    doc.save().fillOpacity(0.07).circle(doc.page.width - 30, 10, 130).fill(BRIGHT).restore();
    doc.rect(0, COVER, doc.page.width, 4).fill(BRIGHT);

    put('L5 FITNESS', LEFT, 28, { size: 10, font: BOLD, color: BRIGHT, spacing: 3 });
    if (GOALS[data.goal]) {
      const label = `Goal: ${GOALS[data.goal]}`;
      const pill = doc.font(BOLD).fontSize(9).widthOfString(label) + 22;
      box(right - pill, 22, pill, 22, BRIGHT, 11);
      put(label, right - pill, 29, { size: 9, font: BOLD, color: DARK, w: pill, align: 'center' });
    }
    put(`Day ${data.days} Progress Report`, LEFT, 48, { size: 26, font: DISPLAY, color: '#ffffff' });
    doc.font(REGULAR).fontSize(10.5).fillColor('#b7c9bd')
      .text(`${data.name || 'Member'}`, LEFT, 86, { width: 300, height: 14, ellipsis: true });
    put(`${dayText(data.start)} to ${dayText(data.end)}`, LEFT, 86, { size: 10.5, color: '#b7c9bd', w: width, align: 'right' });

    // The ring: how much of the way to the target is covered.
    const cx = LEFT + 62;
    const cy = 178;
    ring(cx, cy, 55, w.percent == null ? 0 : w.percent / 100, { track: '#1d3b2a', thick: 12 });
    put(w.percent == null ? '–' : `${w.percent}%`, cx - 50, cy - 20, { size: 26, font: DISPLAY, color: '#ffffff', w: 100, align: 'center' });
    put('to your target', cx - 50, cy + 13, { size: 8, color: '#b7c9bd', w: 100, align: 'center' });

    const side = LEFT + 150;
    const sideW = right - side;
    put('CURRENT WEIGHT', side, 122, { size: 8, font: BOLD, color: '#8fb59c', spacing: 1.5 });
    const now = w.current == null ? '–' : String(w.current);
    put(now, side, 134, { size: 40, font: DISPLAY, color: '#ffffff' });
    const nowW = doc.font(DISPLAY).fontSize(40).widthOfString(now);
    if (w.current != null) put('kg', side + nowW + 6, 157, { size: 15, font: DISPLAY, color: '#8fb59c' });
    const changed = w.change == null ? null : w.change < 0 ? `${Math.abs(w.change)} kg lost` : w.change > 0 ? `${w.change} kg gained` : 'No change in weight';
    const chip = changed ? `${changed} since the start` : 'Not enough weigh-ins yet';
    const chipW = doc.font(BOLD).fontSize(9.5).widthOfString(chip) + 24;
    box(right - chipW, 146, chipW, 26, '#17331f', 13);
    put(chip, right - chipW, 155, { size: 9.5, font: BOLD, color: BRIGHT, w: chipW, align: 'center' });

    doc.moveTo(side, 192).lineTo(right, 192).lineWidth(0.8).strokeColor('#1d3b2a').stroke();
    const toGo = w.current == null || w.target == null ? '–' : w.reached ? 'Reached' : kg(w.remaining);
    [
      { label: 'Start weight', value: kg(w.start) },
      { label: 'Target weight', value: kg(w.target) },
      { label: data.goal === 'maintain' ? 'From target' : 'Still to go', value: toGo, color: BRIGHT },
    ].forEach((item, i) => {
      const x = side + (i * sideW) / 3;
      put(item.label, x, 203, { size: 8, color: '#8fb59c' });
      put(item.value, x, 215, { size: 17, font: DISPLAY, color: item.color ?? '#ffffff' });
    });

    y = COVER + 22;
    if (data.dayNumber < data.days) {
      paragraph(`Progress so far: day ${data.dayNumber} of ${data.days}. The full report is ready on ${dayText(addDays(data.start, data.days - 1))}.`, { size: 9.5, font: ITALIC, color: MUTED });
      y += 4;
    }

    // ── Key numbers ───────────────────────────────────────────────────────────────────────────
    const waistChange = waist.readings >= 2 ? signed(round1(waist.last - waist.first), 'cm') : null;
    const keys = [
      { label: 'Waist', value: waist.last == null ? '–' : `${waist.last} cm`, note: waistChange ? `${waistChange} since first` : waist.readings ? 'one reading' : 'not recorded', color: VIOLET },
      { label: 'BMI', value: data.bmi.current == null ? '–' : String(data.bmi.current), note: data.bmi.start == null || data.bmi.current == null ? 'not enough data' : `${data.bmi.start} at the start`, color: TEAL },
      { label: 'Steps a day', value: data.deviceDerived.avgSteps == null ? '–' : number(data.deviceDerived.avgSteps), note: `goal ${number(habits.steps.goal)}`, color: GREEN },
      { label: 'Water a day', value: habits.water.avgMl == null ? '–' : `${round1(habits.water.avgMl / 1000)} L`, note: `goal ${round1(habits.water.goalMl / 1000)} L`, color: BLUE },
    ];
    const keyW = (width - 24) / 4;
    keys.forEach((k, i) => {
      const x = LEFT + i * (keyW + 8);
      box(x, y, keyW, 68);
      box(x + 12, y + 10, 18, 3, k.color, 1.5);
      put(k.label, x + 12, y + 19, { size: 8.5, color: MUTED });
      put(k.value, x + 12, y + 31, { size: fit(k.value, keyW - 20, 18, DISPLAY), font: DISPLAY });
      put(k.note, x + 12, y + 54, { size: 7.5, color: MUTED });
    });
    y += 86;

    // ── Highlights: the facts that stand out ──────────────────────────────────────────────────
    const ratios = [
      { label: 'Daily check-ins', done: wellbeing?.checkins ?? 0, of: total, unit: 'days' },
      { label: 'Water goal', done: habits.water.met, of: total, unit: 'days' },
      { label: 'Meals logged', done: habits.mealDays, of: total, unit: 'days' },
      { label: 'Agreed actions', done: data.adherence.agreed.completed, of: data.adherence.agreed.total, unit: '' },
      { label: 'Planned meals', done: data.adherence.plan.done, of: data.adherence.plan.planned, unit: '' },
    ].filter((r) => r.of > 0 && r.done > 0);
    const steadiest = [...ratios].sort((a, b) => b.done / b.of - a.done / a.of)[0];
    const stepWeeks = data.weeks.map((x, i) => ({ n: i + 1, steps: x.steps })).filter((x) => x.steps != null);
    const topWeek = [...stepWeeks].sort((a, b) => b.steps - a.steps)[0];
    const highlights = [
      changed && w.start != null && { color: GREEN, title: w.change === 0 ? 'Weight unchanged' : `Weight ${Math.abs(w.change)} kg ${w.change < 0 ? 'lower' : 'higher'}`, detail: `${w.start} kg at the start, ${w.current} kg now` },
      waistChange && { color: VIOLET, title: waist.last === waist.first ? 'Waist unchanged' : `Waist ${Math.abs(round1(waist.last - waist.first))} cm ${waist.last < waist.first ? 'smaller' : 'larger'}`, detail: `${waist.first} cm first, ${waist.last} cm latest` },
      steadiest && { color: AMBER, title: `Most regular: ${steadiest.label.toLowerCase()}`, detail: `${steadiest.done} of ${steadiest.of}${steadiest.unit ? ` ${steadiest.unit}` : ''}` },
      topWeek && { color: BLUE, title: `Most steps: week ${topWeek.n}`, detail: `${number(topWeek.steps)} steps a day that week` },
    ].filter(Boolean);
    if (highlights.length) {
      heading('Highlights', 104);
      const tileW = (width - 8) / 2;
      highlights.forEach((h, i) => {
        const x = LEFT + (i % 2) * (tileW + 8);
        const at = y + Math.floor(i / 2) * 52;
        box(x, at, tileW, 44);
        box(x, at, 4, 44, h.color, 2);
        put(h.title, x + 16, at + 9, { size: fit(h.title, tileW - 26, 11.5, BOLD), font: BOLD });
        put(h.detail, x + 16, at + 27, { size: 8.5, color: MUTED });
      });
      y += Math.ceil(highlights.length / 2) * 52 + 12;
    }

    // ── The weekly weights as a line over a soft fill, with the target dashed ──────────────────
    const points = w.weekly.map((x, i) => ({ i, value: x.avg })).filter((x) => x.value != null);
    heading('Weight, week by week', 150);
    const chartH = Math.max(150, Math.min(180, bottom - y));
    box(LEFT, y, width, chartH);
    if (points.length < 2) {
      put('A chart appears once there are weigh-ins in two different weeks.', LEFT, y + chartH / 2 - 5, { size: 10, color: MUTED, w: width, align: 'center' });
    } else {
      const plot = { x: LEFT + 44, y: y + 18, w: width - 70, h: chartH - 46 };
      const values = points.map((p) => p.value).concat(w.target ?? []);
      const pad = Math.max(0.5, (Math.max(...values) - Math.min(...values)) * 0.12);
      const low = Math.min(...values) - pad;
      const high = Math.max(...values) + pad;
      const span = Math.max(1, w.weekly.length - 1);
      const px = (i) => plot.x + (i / span) * plot.w;
      const py = (v) => plot.y + ((high - v) / (high - low)) * plot.h;
      for (let g = 0; g <= 3; g += 1) {
        const v = low + ((high - low) * g) / 3;
        doc.moveTo(plot.x, py(v)).lineTo(plot.x + plot.w, py(v)).lineWidth(0.7).strokeColor(LINE).stroke();
        put(String(round1(v)), LEFT + 6, py(v) - 4, { size: 8, color: MUTED, w: 30, align: 'right' });
      }
      const trace = () => points.forEach((p, n) => (n ? doc.lineTo(px(p.i), py(p.value)) : doc.moveTo(px(p.i), py(p.value))));
      doc.save();
      trace();
      doc.lineTo(px(points[points.length - 1].i), plot.y + plot.h).lineTo(px(points[0].i), plot.y + plot.h).closePath().fillOpacity(0.18).fill(BRIGHT);
      doc.restore();
      if (w.target != null) {
        doc.save().moveTo(plot.x, py(w.target)).lineTo(plot.x + plot.w, py(w.target)).lineWidth(1.2).dash(4, { space: 3 }).strokeColor(INK).stroke().restore();
        // On the side of the dashed line away from the latest weight, so the two never sit on each other.
        const labelAt = points[points.length - 1].value >= w.target ? py(w.target) + 4 : py(w.target) - 11;
        put(`Target ${w.target} kg`, plot.x, labelAt, { size: 8, font: BOLD, w: plot.w, align: 'right' });
      }
      trace();
      doc.lineWidth(2.4).lineJoin('round').strokeColor(GREEN).stroke();
      for (const p of points) {
        doc.circle(px(p.i), py(p.value), 3.2).fill('#ffffff');
        doc.circle(px(p.i), py(p.value), 3.2).lineWidth(1.6).strokeColor(GREEN).stroke();
      }
      for (const p of [points[0], points[points.length - 1]]) put(`${p.value}`, px(p.i) - 20, py(p.value) - 15, { size: 9, font: BOLD, color: GREEN, w: 40, align: 'center' });
      w.weekly.forEach((_, i) => put(`W${i + 1}`, px(i) - 14, plot.y + plot.h + 9, { size: 7.5, color: MUTED, w: 28, align: 'center' }));
    }
    y += chartH + 16;

    // ── Habits as rings ───────────────────────────────────────────────────────────────────────
    const ofDays = (n) => `${n} of ${total} days`;
    const dial = [
      { label: 'Daily check-ins', color: BLUE, share: (wellbeing?.checkins ?? 0) / total, text: ofDays(wellbeing?.checkins ?? 0) },
      { label: 'Step goal reached', color: GREEN, share: habits.steps.days ? habits.steps.met / total : null, text: habits.steps.days ? ofDays(habits.steps.met) : 'no step counts' },
      { label: 'Water goal reached', color: TEAL, share: habits.water.days ? habits.water.met / total : null, text: habits.water.days ? ofDays(habits.water.met) : 'no water logged' },
      { label: 'Meals logged', color: VIOLET, share: habits.mealDays ? habits.mealDays / total : null, text: habits.mealDays ? ofDays(habits.mealDays) : 'no meals logged' },
      { label: 'Agreed weekly actions', color: AMBER, share: data.adherence.agreed.total ? data.adherence.agreed.completed / data.adherence.agreed.total : null, text: data.adherence.agreed.total ? `${data.adherence.agreed.completed} of ${data.adherence.agreed.total}` : 'none agreed' },
      { label: 'Planned meals eaten', color: ROSE, share: data.adherence.plan.planned ? data.adherence.plan.done / data.adherence.plan.planned : null, text: data.adherence.plan.planned ? `${data.adherence.plan.done} of ${data.adherence.plan.planned}` : 'no meal plan' },
    ];
    newPage();
    heading('Your habits', 244);
    const cellW = (width - 16) / 3;
    dial.forEach((d, i) => {
      const x = LEFT + (i % 3) * (cellW + 8);
      const at = y + Math.floor(i / 3) * 122;
      box(x, at, cellW, 114);
      ring(x + cellW / 2, at + 42, 28, d.share, { color: d.color, thick: 8 });
      put(d.share == null ? '–' : `${Math.round(d.share * 100)}%`, x, at + 35, { size: 13, font: DISPLAY, w: cellW, align: 'center' });
      put(d.label, x, at + 82, { size: 9.5, font: BOLD, w: cellW, align: 'center' });
      put(d.text, x, at + 97, { size: 8.5, color: MUTED, w: cellW, align: 'center' });
    });
    y += 256;

    // ── Steps, week by week, against the daily goal ───────────────────────────────────────────
    if (stepWeeks.length) {
      heading('Steps a day, week by week', 138);
      box(LEFT, y, width, 132);
      const plot = { x: LEFT + 20, y: y + 20, w: width - 40, h: 84 };
      const goal = habits.steps.goal;
      const high = Math.max(goal, topWeek.steps) * 1.08;
      const slot = plot.w / data.weeks.length;
      const barW = Math.min(26, slot * 0.6);
      data.weeks.forEach((week, i) => {
        const x = plot.x + i * slot + (slot - barW) / 2;
        if (week.steps != null) {
          const h = Math.max(3, (week.steps / high) * plot.h);
          box(x, plot.y + plot.h - h, barW, h, week.steps >= goal ? GREEN : BRIGHT, 3);
          // Inside the bar, so the number never meets the goal line; a very short bar carries it on top.
          put(`${round1(week.steps / 1000)}k`, x - 10, plot.y + plot.h - h + (h < 16 ? -10 : 5), { size: 7, font: BOLD, color: h < 16 ? MUTED : week.steps >= goal ? '#ffffff' : DARK, w: barW + 20, align: 'center' });
        }
        put(`W${i + 1}`, x - 10, plot.y + plot.h + 8, { size: 7.5, color: MUTED, w: barW + 20, align: 'center' });
      });
      const goalY = plot.y + plot.h - (goal / high) * plot.h;
      doc.save().moveTo(plot.x, goalY).lineTo(plot.x + plot.w, goalY).lineWidth(1).dash(3, { space: 3 }).strokeColor(INK).stroke().restore();
      put(`Goal ${number(goal)}`, plot.x, goalY - 10, { size: 7.5, font: BOLD, w: plot.w, align: 'right' });
      y += 148;
    }

    // ── Sleep and wellbeing ───────────────────────────────────────────────────────────────────
    heading('Sleep and wellbeing (self-reported check-ins)', 72);
    if (!wellbeing) {
      paragraph('No check-ins in this period. Days without a check-in are unknown, not bad days.', { font: ITALIC, color: MUTED });
    } else {
      const four = (width - 24) / 4;
      [
        { label: 'Average sleep', value: wellbeing.sleepHours, unit: 'hours a night', dots: null, color: VIOLET },
        { label: 'Energy', value: wellbeing.energy, unit: 'out of 5', dots: wellbeing.energy, color: GREEN },
        { label: 'Hunger', value: wellbeing.hunger, unit: 'out of 5', dots: wellbeing.hunger, color: AMBER },
        { label: 'Stress', value: wellbeing.stress, unit: 'out of 5', dots: wellbeing.stress, color: ROSE },
      ].forEach((m, i) => {
        const x = LEFT + i * (four + 8);
        box(x, y, four, 72);
        put(m.label, x, y + 9, { size: 8.5, color: MUTED, w: four, align: 'center' });
        put(m.value == null ? '–' : String(m.value), x, y + 22, { size: 18, font: DISPLAY, w: four, align: 'center' });
        put(m.value == null ? 'not recorded' : m.unit, x, y + 46, { size: 8, color: MUTED, w: four, align: 'center' });
        if (m.dots != null) for (let d = 0; d < 5; d += 1) doc.circle(x + four / 2 - 24 + d * 12, y + 62, 3.4).fill(d < Math.round(m.dots) ? m.color : TRACK);
      });
      y += 84;
    }

    // ── Week by week ──────────────────────────────────────────────────────────────────────────
    const columns = [
      { title: 'Week', x: 8, w: 40 }, { title: 'From', x: 48, w: 56 }, { title: 'Weight', x: 104, w: 66 },
      { title: 'Change', x: 170, w: 62 }, { title: 'Steps a day', x: 232, w: 76 }, { title: 'Check-ins', x: 308, w: 66 },
      { title: 'Actions', x: 374, w: 70 }, { title: 'Meals', x: 444, w: 60 },
    ];
    const tableHead = () => {
      box(LEFT, y, width, 20, DARK, 5);
      for (const c of columns) put(c.title, LEFT + c.x, y + 6, { size: 8.5, font: BOLD, color: '#ffffff' });
      y += 22;
    };
    newPage();
    heading('Week by week', 60);
    tableHead();
    let previous = null;
    data.weeks.forEach((week, i) => {
      if (y + 18 > bottom) {
        newPage();
        tableHead();
      }
      if (i % 2) box(LEFT, y, width, 18, SOFT, 3);
      const change = week.weight != null && previous != null ? signed(round1(week.weight - previous), 'kg') : '–';
      if (week.weight != null) previous = week.weight;
      const cells = [
        `W${i + 1}`,
        // The first week begins part way through when the programme did not start on a Monday.
        dayText(week.weekStart < data.start ? data.start : week.weekStart, false),
        kg(week.weight), change, week.steps == null ? '–' : number(week.steps), String(week.checkins || '–'),
        week.total ? `${week.completed} of ${week.total}` : '–',
        week.mealPercent == null ? '–' : `${week.mealPercent}%`,
      ];
      cells.forEach((text, n) => put(text, LEFT + columns[n].x, y + 5, { size: 9, font: n === 2 ? BOLD : REGULAR }));
      // A hair of a bar under the actions shows how full the week was.
      if (week.total) bar(LEFT + columns[6].x, y + 15, 44, week.completed / week.total, 2);
      y += 18;
    });
    y += 6;
    paragraph('Weight is the average of the weigh-ins in each week, which smooths out day-to-day changes. A dash means nothing was logged.', { size: 8.5, font: ITALIC, color: MUTED });
    y += 14;

    // ── Readings, by where they came from ─────────────────────────────────────────────────────
    // The readings stay together: on this page when they all fit, otherwise starting on the next one.
    const readingsHeight = 190 + (data.selfReported.length + data.clinician.length) * 17;
    heading('Measurements, by where they came from', Math.min(readingsHeight, 600));
    /** A small title inside the section. It moves to the next page rather than sit alone at the foot of one. */
    const subheading = (text) => {
      ensure(48);
      put(text, LEFT, y, { size: 10.5, font: BOLD });
      y += 18;
    };
    const readings = (list) => {
      if (!list.length) return paragraph('None in this period.', { size: 9.5, font: ITALIC, color: MUTED });
      for (const m of list) {
        ensure(17);
        put(dayText(m.day), LEFT + 8, y + 3, { size: 9.5, color: MUTED });
        put(readingName(m), LEFT + 108, y + 3, { size: 9.5 });
        put(readingValue(m), LEFT, y + 3, { size: 9.5, font: BOLD, w: width - 8, align: 'right' });
        doc.moveTo(LEFT, y + 16).lineTo(right, y + 16).lineWidth(0.5).strokeColor(LINE).stroke();
        y += 17;
      }
    };
    subheading('Typed in by the member (self-reported)');
    readings(data.selfReported);
    y += 8;
    subheading('Counted by the phone (device-derived)');
    paragraph(data.deviceDerived.stepDays
      ? `Steps on ${plural(data.deviceDerived.stepDays, 'day')}, about ${number(data.deviceDerived.avgSteps)} a day.`
      : 'No step counts in this period.', { size: 9.5 });
    y += 8;
    subheading('Checked against a report (clinician-verified)');
    readings(data.clinician);
    if (data.clinicalWithheld) paragraph('The member has chosen not to share clinical readings, so they are left out of this copy.', { size: 9.5, font: ITALIC, color: MUTED });

    // ── Notes from the coach ──────────────────────────────────────────────────────────────────
    if (data.reviews.length) {
      y += 16;
      // The notes and the closing words stay together when they fit on a page.
      doc.font(REGULAR).fontSize(10);
      const notesHeight = data.reviews.reduce(
        (sum, r) => sum + 24 + [r.barriers, r.coachFeedback].filter(Boolean).reduce((a, text) => a + doc.heightOfString(text, { width }) + 6, 0), 100);
      heading('Notes from your coach', Math.min(notesHeight, 600));
      for (const r of data.reviews) {
        subheading(`Week of ${dayText(r.weekStart)}`);
        if (r.barriers) paragraph(`What got in the way: ${r.barriers}`);
        if (r.coachFeedback) paragraph(`Feedback: ${r.coachFeedback}`);
        y += 6;
      }
    }

    // ── Closing note ──────────────────────────────────────────────────────────────────────────
    ensure(70);
    y += 14;
    doc.moveTo(LEFT, y).lineTo(right, y).lineWidth(1).strokeColor(LINE).stroke();
    y += 10;
    paragraph('Self-reported numbers are what the member entered. Readings are shown as recorded and are not interpreted: this report is not a diagnosis and does not replace advice from a doctor. Weight can change for many reasons, and a plan is only changed by your dietitian together with you.', { size: 8.5, font: ITALIC, color: MUTED });

    // Every page: who it is from and the page number.
    const pages = doc.bufferedPageRange();
    for (let i = 0; i < pages.count; i += 1) {
      doc.switchToPage(pages.start + i);
      doc.page.margins.bottom = 0; // the footer sits in the margin and must not start another page
      const at = doc.page.height - 34;
      put(`L5 Fitness  •  Day ${data.days} report  •  prepared on ${dayText(data.generatedOn)}`, LEFT, at, { size: 8, color: MUTED });
      put(`Page ${i + 1} of ${pages.count}`, LEFT, at, { size: 8, color: MUTED, w: width, align: 'right' });
    }
    doc.end();
  });
}

module.exports = { render };
