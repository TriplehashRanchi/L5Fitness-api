/**
 * The 30/60/90-day progress summary as a PDF. Numbers are grouped by where they came from (typed by the
 * member, counted by the phone, checked against a report) and are never blended or interpreted.
 */
const PDFDocument = require('pdfkit');
const { KINDS } = require('../models/measurement.model');
const { addDays } = require('../controllers/validate');

const GREEN = '#1a8f40';
const INK = '#16201a';
const MUTED = '#5d6b62';
const LINE = '#d6ddd8';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** 2026-11-09 -> "9 Nov 2026" */
const dayText = (d) => {
  const [y, m, day] = d.split('-').map(Number);
  return `${day} ${MONTHS[m - 1]} ${y}`;
};
const kg = (n) => (n == null ? 'not recorded' : `${n} kg`);
const signed = (n, unit) => (n == null ? 'not enough data' : `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n)} ${unit}`);

/** "128/82 mmHg", "5.6 %" and so on. */
function readingText(m) {
  const k = KINDS[m.kind];
  const value = m.kind === 'bp' ? `${m.value}/${m.value2}` : `${m.value}`;
  const context = m.context ? ` (${m.context.replace('_', ' ')})` : '';
  return `${k.label}: ${value} ${m.unit}${context}`;
}

function render(data) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margins: { top: 54, bottom: 64, left: 48, right: 48 }, info: { Title: `Day ${data.days} progress summary`, Author: 'L5 Fitness' } });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
    const width = doc.page.width - 96;

    const heading = (text) => {
      if (doc.y > doc.page.height - 150) doc.addPage();
      doc.moveDown(1.1).font('Helvetica-Bold').fontSize(12).fillColor(GREEN).text(text.toUpperCase(), { characterSpacing: 1 });
      doc.moveTo(48, doc.y + 3).lineTo(48 + width, doc.y + 3).strokeColor(LINE).lineWidth(1).stroke();
      doc.moveDown(0.6);
    };
    const row = (label, value) => {
      const y = doc.y;
      doc.font('Helvetica').fontSize(10.5).fillColor(MUTED).text(label, 48, y, { width: 190 });
      doc.font('Helvetica-Bold').fillColor(INK).text(value, 240, y, { width: width - 192 });
      doc.moveDown(0.25);
    };
    const line = (text, color = INK) => doc.font('Helvetica').fontSize(10.5).fillColor(color).text(text, 48, doc.y, { width });
    const note = (text) => doc.font('Helvetica-Oblique').fontSize(9.5).fillColor(MUTED).text(text, 48, doc.y, { width });

    // Header
    doc.font('Helvetica-Bold').fontSize(10).fillColor(GREEN).text('L5 FITNESS', { characterSpacing: 3 });
    doc.moveDown(0.3).font('Helvetica-Bold').fontSize(22).fillColor(INK).text(`Day ${data.days} progress summary`);
    doc.moveDown(0.2).font('Helvetica').fontSize(11).fillColor(MUTED).text(
      `${data.name || 'Member'} · Day 1 to day ${data.dayNumber} (${dayText(data.start)} to ${dayText(data.end)})` +
        (data.dayNumber < data.days ? ` · day ${data.days} is on ${dayText(addDays(data.start, data.days - 1))}` : '')
    );

    // Weight
    heading('Weight');
    row('Start', kg(data.weight.start));
    row('Now (this week\'s average)', kg(data.weight.current));
    row('Change since the start', signed(data.weight.change, 'kg'));
    row('Target', kg(data.weight.target));
    doc.moveDown(0.4);
    note('Weekly averages of weigh-ins, which smooth out day-to-day changes:');
    doc.moveDown(0.2);
    for (const w of data.weight.weekly) line(`Week of ${dayText(w.weekStart)}: ${w.avg == null ? 'no weigh-ins' : `${w.avg} kg (${w.weighIns} weigh-in${w.weighIns === 1 ? '' : 's'})`}`);

    heading('Waist');
    row('First reading', data.waist.first == null ? 'not recorded' : `${data.waist.first} cm`);
    row('Latest reading', data.waist.last == null ? 'not recorded' : `${data.waist.last} cm`);
    row('Change', data.waist.readings >= 2 ? signed(Math.round((data.waist.last - data.waist.first) * 10) / 10, 'cm') : 'needs two readings');

    // Adherence
    heading('Following the plan');
    row('Agreed weekly actions done', data.adherence.agreed.total ? `${data.adherence.agreed.completed} of ${data.adherence.agreed.total} (${data.adherence.agreedPercent}%)` : 'none agreed');
    row('Planned meals ticked', data.adherence.plan.planned ? `${data.adherence.plan.done} of ${data.adherence.plan.planned} (${data.adherence.planPercent}%)` : 'no meal plan');
    doc.moveDown(0.4);
    for (const w of data.adherence.weeks) line(`Week of ${dayText(w.weekStart)}: ${w.total ? `${w.completed} of ${w.total} agreed actions` : 'no agreed actions'}${w.planPercent == null ? '' : `, ${w.planPercent}% of meals`}`);

    // Wellbeing
    heading('Sleep and wellbeing (self-reported check-ins)');
    if (!data.wellbeing) {
      note('No check-ins in this period. Days without a check-in are unknown, not bad days.');
    } else {
      row('Check-ins', `${data.wellbeing.checkins}`);
      row('Average sleep', data.wellbeing.sleepHours == null ? 'not recorded' : `${data.wellbeing.sleepHours} hours`);
      row('Average energy', data.wellbeing.energy == null ? 'not recorded' : `${data.wellbeing.energy} out of 5`);
      row('Average hunger', data.wellbeing.hunger == null ? 'not recorded' : `${data.wellbeing.hunger} out of 5`);
      row('Average stress', data.wellbeing.stress == null ? 'not recorded' : `${data.wellbeing.stress} out of 5`);
    }

    // Where the numbers came from
    heading('Measurements, by where they came from');
    doc.font('Helvetica-Bold').fontSize(10.5).fillColor(INK).text('Typed in by the member (self-reported)');
    doc.moveDown(0.2);
    if (!data.selfReported.length) note('None in this period.');
    for (const m of data.selfReported) line(`${dayText(m.day)}  ${readingText(m)}`);
    doc.moveDown(0.6);
    doc.font('Helvetica-Bold').fontSize(10.5).fillColor(INK).text('Counted by the phone (device-derived)');
    doc.moveDown(0.2);
    if (data.deviceDerived.stepDays) line(`Steps on ${data.deviceDerived.stepDays} days, about ${data.deviceDerived.avgSteps} a day.`);
    else note('No step counts in this period.');
    doc.moveDown(0.6);
    doc.font('Helvetica-Bold').fontSize(10.5).fillColor(INK).text('Checked against a report (clinician-verified)');
    doc.moveDown(0.2);
    if (!data.clinician.length) note('None in this period.');
    for (const m of data.clinician) line(`${dayText(m.day)}  ${readingText(m)}`);
    if (data.clinicalWithheld) {
      doc.moveDown(0.4);
      note('The member has chosen not to share clinical readings, so they are left out of this copy.');
    }

    // Coach notes
    if (data.reviews.length) {
      heading('Notes from your coach');
      for (const r of data.reviews) {
        doc.font('Helvetica-Bold').fontSize(10.5).fillColor(INK).text(`Week of ${dayText(r.weekStart)}`);
        if (r.barriers) line(`What got in the way: ${r.barriers}`);
        if (r.coachFeedback) line(`Feedback: ${r.coachFeedback}`);
        doc.moveDown(0.5);
      }
    }

    // Closing note
    doc.moveDown(1.2);
    doc.moveTo(48, doc.y).lineTo(48 + width, doc.y).strokeColor(LINE).stroke();
    doc.moveDown(0.5);
    note('Self-reported numbers are what the member entered. Readings are shown as recorded and are not interpreted: this summary is not a diagnosis and does not replace advice from a doctor. Weight can change for many reasons, and a plan is only changed by your dietitian together with you.');
    doc.moveDown(0.5);
    note(`Prepared on ${dayText(data.generatedOn)}.`);
    doc.end();
  });
}

module.exports = { render };
