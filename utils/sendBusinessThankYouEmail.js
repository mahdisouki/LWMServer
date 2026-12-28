const fs = require('fs');
const path = require('path');
const nodemailer = require('nodemailer');
const { addStagingToSubject, addStagingBanner } = require('./emailHelpers');

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function contactName(task) {
  const person = [task.firstName, task.lastName]
    .map((part) => (part ? String(part).trim() : ''))
    .filter(Boolean)
    .join(' ');
  return person || 'there';
}

function companyName(task) {
  const business = task.bussinessName ? String(task.bussinessName).trim() : '';
  if (business) return business;
  const person = contactName(task);
  return person === 'there' ? 'your company' : person;
}

function customerAddress(task) {
  const line = task.collectionAddress ? String(task.collectionAddress).trim() : '';
  if (!line) return '';

  const postcode = task.postcode ? String(task.postcode).trim() : '';
  if (!postcode) return line;

  const compact = (value) => value.toUpperCase().replace(/\s+/g, '');
  if (compact(line).includes(compact(postcode))) return line;
  return `${line}, ${postcode}`;
}

function collectionDate(task) {
  if (!task.date) return '';
  const date = new Date(task.date);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'Europe/London',
  });
}

function clearanceDetails(task) {
  const address = customerAddress(task);
  const date = collectionDate(task);
  if (address && date) return ` at ${address} on ${date}`;
  if (address) return ` at ${address}`;
  if (date) return ` on ${date}`;
  return '';
}

const sendBusinessThankYouEmail = async (task) => {
  const email = task?.email ? String(task.email).trim() : '';
  if (!email || !email.includes('@')) {
    throw new Error('A valid customer email is required to send the business thank-you');
  }

  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: {
      user: process.env.EMAIL_USER,
      pass: process.env.EMAIL_PASSWORD,
    },
  });

  const templatePath = path.join(__dirname, '../public/templates/businessThankYou.html');
  let template = fs.readFileSync(templatePath, 'utf8');

  const company = companyName(task);

  template = template
    .replace(/{{contactName}}/g, escapeHtml(contactName(task)))
    .replace(/{{companyName}}/g, escapeHtml(company))
    .replace(/{{clearanceDetails}}/g, escapeHtml(clearanceDetails(task)));

  const subject = `Supporting ${company}'s upcoming projects (+ preferred rates)`;

  await transporter.sendMail({
    from: `"London Waste Management" <${process.env.EMAIL_USER}>`,
    to: email,
    subject: addStagingToSubject(subject),
    html: addStagingBanner(template),
  });
};

module.exports = sendBusinessThankYouEmail;
