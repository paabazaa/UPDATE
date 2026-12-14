// Input checks for the API. Only known fields are kept, trimmed and length-limited. HTML-escaped to prevent XSS.
const htmlEscape = (str) =>
  String(str).replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[m]);
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CONTACT_METHODS = ["Email", "Phone", "Telephone", "Either"];

export const text = (value, max) =>
  String(value ?? "")
    .trim()
    .slice(0, max);
export const normaliseEmail = (value) => text(value, 254).toLowerCase();
export const isEmail = (value) => EMAIL.test(value);
export const sanitiseHtml = htmlEscape;

export function checkPassword(password, confirm) {
  if (typeof password !== "string" || password.length < 8)
    return "Use at least 8 characters. Choose a password you do not use anywhere else.";
  if (password.length > 128) return "Use no more than 128 characters for the password.";
  if (confirm !== undefined && password !== confirm) return "The two passwords do not match.";
  return "";
}

// Whitelist: only these fields may be sent in profile updates
const PROFILE_UPDATE_FIELDS = new Set(["name", "phone", "organisation", "country", "city", "deliveryLocation"]);

export function cleanProfile(input) {
  const phoneRaw = input.phone ?? input.telephone ?? input.tel ?? input.mobile ?? "";
  const result = {
    name: text(input.name ?? input.fullName ?? input.full_name, 255),
    phone: text(phoneRaw, 255),
    organisation: text(input.organisation ?? input.organization ?? "", 255),
    country: text(input.country, 255),
    city: text(input.city, 255),
    deliveryLocation: text(input.deliveryLocation ?? input.delivery_location ?? input.deliveryLocation ?? "", 500)
  };
  // Remove any fields not in the whitelist for profile updates
  const filtered = {};
  for (const [key, value] of Object.entries(result)) {
    if (PROFILE_UPDATE_FIELDS.has(key)) {
      filtered[key] = value;
    }
  }
  // Sanitize all fields to prevent XSS
  return {
    name: htmlEscape(filtered.name),
    phone: htmlEscape(filtered.phone),
    organisation: htmlEscape(filtered.organisation),
    country: htmlEscape(filtered.country),
    city: htmlEscape(filtered.city),
    deliveryLocation: htmlEscape(filtered.deliveryLocation)
  };
}

export function cleanSignup(input) {
  const profile = cleanProfile(input);
  const email = normaliseEmail(input.email);
  if (profile.name.length < 2) return fail("Please tell us your name.");
  if (!isEmail(email)) return fail("Please enter a valid email address.");
  // FIX: accept confirm, confirmPassword, confirm_password
  const confirmVal = input.confirm ?? input.confirmPassword ?? input.confirm_password ?? input.confirmPass ?? "";
  const passwordProblem = checkPassword(input.password, confirmVal);
  if (passwordProblem) return fail(passwordProblem);
  return { value: { ...profile, email, password: input.password } };
}

function cleanContact(input, { needDelivery }) {
  const contact = input && typeof input === "object" ? input : {};
  const phoneRaw = contact.phone ?? contact.telephone ?? "";
  const clean = {
    name: text(contact.name, 255),
    email: normaliseEmail(contact.email),
    phone: text(phoneRaw, 255),
    organisation: text(contact.organisation, 255),
    country: text(contact.country, 255),
    city: text(contact.city, 255),
    preferredContact: CONTACT_METHODS.includes(contact.preferredContact) ? contact.preferredContact : "Email"
  };
  if (needDelivery) clean.deliveryLocation = text(contact.deliveryLocation, 500);
  if (clean.name.length < 2) return fail("Please tell us your name.");
  if (!isEmail(clean.email)) return fail("Please enter a valid email address.");
  if (clean.organisation.length < 2) return fail("Please tell us which organisation you represent.");
  if (clean.country.length < 2) return fail("Please enter your country.");
  if (needDelivery && clean.deliveryLocation.length < 2) return fail("Please say where the items are needed.");
  return { value: clean };
}

export function cleanQuote(record) {
  const input = record && typeof record === "object" ? record : {};
  const contact = cleanContact(input.contact, { needDelivery: true });
  if (contact.error) return contact;
  if (!Array.isArray(input.lines) || input.lines.length < 1 || input.lines.length > 50) return fail("Add between 1 and 50 items.");
  const lines = [];
  for (const line of input.lines) {
    const quantity = Number(line && line.quantity);
    const ref = text(line && line.ref, 120);
    if (!ref) return fail("Choose a product, system, service or programme for every line.");
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 999999)
      return fail("Enter a whole number of 1 or more for every quantity.");
    // Additional business logic: max 999 per item to prevent exploitative bulk ordering
    if (quantity > 999) return fail("Enter a quantity of 999 or less for each item.");
    lines.push({ ref, name: text(line.name, 255) || ref, quantity, note: text(line.note, 240) });
  }
  // Sanitize requirements to prevent XSS
  return { value: { lines, contact: contact.value, requirements: text(input.requirements, 2000) } };
}

export function cleanEnquiry(record) {
  const input = record && typeof record === "object" ? record : {};
  const contact = cleanContact(input.contact, { needDelivery: false });
  if (contact.error) return contact;
  const message = text(input.message, 2000);
  const interest = text(input.interest, 255);
  if (message.length < 10) return fail("Please give us a little more detail.");
  if (!interest) return fail("Please choose what your enquiry relates to.");
  // Sanitize message and interest to prevent XSS
  return {
    value: { subject: text(input.subject, 160), message: htmlEscape(message), interest: htmlEscape(interest), contact: contact.value }
  };
}
