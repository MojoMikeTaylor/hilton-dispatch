/* Node test for address geocode picking. Run: node js/maps.test.js */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const sandbox = { window: {}, console };
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, "maps.js"), "utf8"), sandbox);
const M = sandbox.window.HDMaps;

function assert(cond, msg) {
  if (!cond) {
    console.error("FAIL:", msg);
    process.exitCode = 1;
  } else {
    console.log("ok —", msg);
  }
}

const customer = "24015 OR-140, Eagle Point, OR 97524";
const hints = M.parseAddressHints(customer);
assert(hints.zip === "97524", "customer ZIP is read from the typed address");
assert(M.parseAddressHints("24015 OR-140, Eagle Point, OR").zip === "", "a 5-digit house number is not treated as the ZIP");
assert(hints.city === "Eagle Point", "customer city is read from the typed address");
assert(hints.house === "24015", "customer house number is read from the typed address");

const yardHints = M.parseAddressHints("8087 Blackwell Road, Central Point, Oregon 97502");
assert(yardHints.zip === "97502" && yardHints.city === "Central Point" && yardHints.house === "8087", "yard address keeps city, ZIP, and house number");

const zipCenter = { lat: 42.43842, lng: -122.56164 };
const blyHighway = {
  lat: 42.39799,
  lng: -121.04279,
  label: "OR-140, Oregon, USA",
  zip: "",
  city: "",
  house: "",
  route: "Oregon 140",
  types: ["route"],
  locationType: "GEOMETRIC_CENTER",
  partial: true,
};
const eaglePointHouse = {
  lat: 42.39308,
  lng: -122.459,
  label: "24015 OR-140, Eagle Point, OR 97524, USA",
  zip: "97524",
  city: "Eagle Point",
  house: "24015",
  route: "Oregon 140",
  types: ["premise", "street_address"],
  locationType: "ROOFTOP",
  partial: true,
};

assert(M.milesBetween(blyHighway, zipCenter) > 25, "Bly highway pin is more than 25 miles from ZIP 97524");
assert(M.milesBetween(eaglePointHouse, zipCenter) < 25, "Eagle Point house is inside the ZIP 97524 area");
assert(!!M.resultConflicts(blyHighway, hints, zipCenter), "highway-only Bly match is rejected for the Eagle Point address");
assert(!M.resultConflicts(eaglePointHouse, hints, zipCenter), "Eagle Point rooftop is accepted even when Google marks a partial match");

const picked = M.pickBestHit([blyHighway, eaglePointHouse], hints, zipCenter);
assert(picked && picked.lat === eaglePointHouse.lat && picked.lng === eaglePointHouse.lng, "picker skips the first highway result and keeps the Eagle Point house");

const onlyHighway = M.pickBestHit([blyHighway], hints, zipCenter);
assert(!onlyHighway, "a lone highway match far from the stated ZIP is not used");

const wrongZip = Object.assign({}, eaglePointHouse, { zip: "97622", city: "Bly", lat: 42.39799, lng: -121.04279 });
assert(!!M.resultConflicts(wrongZip, hints, zipCenter), "a result in another ZIP is rejected");

const yardHit = {
  lat: 42.41695,
  lng: -122.96933,
  label: "8087 Blackwell Rd, Central Point, OR 97502, USA",
  zip: "97502",
  city: "Central Point",
  house: "8087",
  route: "Blackwell Road",
  types: ["premise", "street_address"],
  locationType: "GEOMETRIC_CENTER",
  partial: false,
};
const yardZip = { lat: 42.376, lng: -122.916 };
assert(!M.resultConflicts(yardHit, yardHints, yardZip), "mothership yard still geocodes inside its own ZIP");
assert(M.pickBestHit([yardHit], yardHints, yardZip).house === "8087", "yard house number stays selected");

const mapsSrc = fs.readFileSync(path.join(__dirname, "maps.js"), "utf8");
assert(mapsSrc.includes("pickBestHit"), "Google geocoding chooses among returned matches");
assert(!/resolve\(\{ lat: loc\.lat\(\), lng: loc\.lng\(\), label: results\[0\]\.formatted_address \}\)/.test(mapsSrc), "Google geocoding no longer quotes the first result blindly");
assert(mapsSrc.includes("err.mismatch"), "a city/ZIP mismatch stops the quote instead of falling back");

if (!process.exitCode) console.log("maps tests passed");
