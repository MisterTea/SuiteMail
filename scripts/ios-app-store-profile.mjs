import { sign, X509Certificate } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const [bundleIdentifier, certificatePath, profilePath] = process.argv.slice(2);
const { ASC_API_KEY, ASC_ISSUER_ID, ASC_KEY_PATH } = process.env;
const privateKey = await readFile(ASC_KEY_PATH);
const certificate = new X509Certificate(await readFile(certificatePath));
const now = Math.floor(Date.now() / 1000);
const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const claims = `${encode({ alg: "ES256", kid: ASC_API_KEY, typ: "JWT" })}.${encode({
  iss: ASC_ISSUER_ID, iat: now, exp: now + 600, aud: "appstoreconnect-v1",
})}`;
const signature = sign("sha256", Buffer.from(claims), { key: privateKey, dsaEncoding: "ieee-p1363" });
const token = `${claims}.${signature.toString("base64url")}`;

async function request(resource, query = {}, body) {
  const url = new URL(`/v1/${resource}`, "https://api.appstoreconnect.apple.com");
  url.search = new URLSearchParams(query).toString();
  const response = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    const details = error.errors?.map(({ title, detail }) => `${title}: ${detail}`).join("; ");
    throw new Error(`App Store Connect ${resource} returned HTTP ${response.status}${details ? `: ${details}` : ""}`);
  }
  return (await response.json()).data;
}

const [bundleIds, certificates] = await Promise.all([
  request("bundleIds", { "filter[identifier]": bundleIdentifier }),
  request("certificates", { "filter[serialNumber]": certificate.serialNumber }),
]);
const bundle = bundleIds.find(({ attributes }) => attributes.identifier === bundleIdentifier);
const distributionCertificate = certificates.find(({ attributes }) =>
  attributes.certificateContent && certificate.raw.equals(Buffer.from(attributes.certificateContent, "base64")),
);
if (!bundle || !distributionCertificate) {
  throw new Error("App Store Connect did not return the SuiteMail bundle ID and installed distribution certificate.");
}

const name = `SuiteMail TestFlight CI ${certificate.serialNumber}`;
const profiles = await request(`bundleIds/${bundle.id}/profiles`, { limit: "200" });
const active = profiles.find(({ attributes }) => attributes.name.startsWith(name) &&
  attributes.profileType === "IOS_APP_STORE" && attributes.profileState === "ACTIVE" &&
  Date.parse(attributes.expirationDate) > Date.now());
const profile = active ?? await request("profiles", {}, {
  data: {
    type: "profiles",
    attributes: { name: `${name} ${now}`, profileType: "IOS_APP_STORE" },
    relationships: {
      bundleId: { data: { type: "bundleIds", id: bundle.id } },
      certificates: { data: [{ type: "certificates", id: distributionCertificate.id }] },
    },
  },
});
await writeFile(profilePath, Buffer.from(profile.attributes.profileContent, "base64"), { mode: 0o600 });
