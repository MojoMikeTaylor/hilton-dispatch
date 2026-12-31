/* Hilton Dispatch — routing
   Prefers Google Maps JavaScript API (Geocoder + DirectionsService) when a key is saved.
   Falls back to Nominatim + OSRM so the yard can run on day one with no key. */

window.HDMaps = {
  lastRoute: null,
  _googleLoading: null,
  _suggestTimer: null,
  hoverSuggest: false,

  OR_VIEWBOX: "-124.6,46.3,-116.5,41.98",
  ROGUE_CENTER: { lat: 42.35, lng: -122.87 },
  ROGUE_RADIUS_M: 80 * 1609.34,

  oregonizeQuery(query) {
    const q = (query || "").trim();
    if (!q) return q;
    if (/\b(or|oregon)\b/i.test(q)) return q;
    return q + " Oregon";
  },

  typedHouseNumber(query) {
    const m = String(query || "").trim().match(/^(\d+[A-Za-z]?)\b/);
    return m ? m[1] : "";
  },

  labelHasHouseNumber(label, num) {
    const text = String(label || "");
    if (num) {
      return new RegExp("(^|\\s)" + String(num).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b").test(text);
    }
    return /^\s*\d+/.test(text);
  },

  keepHouseNumber(typed, suggestion) {
    const label = String(suggestion || "").trim();
    const num = this.typedHouseNumber(typed);
    if (!num) return label;
    if (this.labelHasHouseNumber(label, num)) return label;
    return num + " " + label.replace(/^\s+/, "");
  },

  preferStreetNumber(hits, typed) {
    const num = this.typedHouseNumber(typed);
    const list = (hits || []).slice();
    list.sort((a, b) => {
      const aN = this.labelHasHouseNumber(a.label, num) ? 0 : 1;
      const bN = this.labelHasHouseNumber(b.label, num) ? 0 : 1;
      return aN - bN;
    });
    return list;
  },

  MAX_ZIP_MILES: 25,
  _zipCenters: {},

  parseAddressHints(query) {
    const text = String(query || "").trim();
    const zipMatch =
      text.match(/\b(?:OR|Oregon)\s+(\d{5})(?:-\d{4})?\b/i) ||
      text.match(/\b(\d{5})(?:-\d{4})?\s*$/);
    const zip = zipMatch ? zipMatch[1] : "";
    const house = this.typedHouseNumber(text);
    let city = "";
    const commaCity = text.match(/,\s*([^,]+?)\s*,\s*(?:OR|Oregon)\b/i);
    if (commaCity) city = commaCity[1].trim();
    else {
      const loose = text.match(/,\s*([^,]+?)\s+(?:OR|Oregon)\b/i);
      if (loose) city = loose[1].replace(/\b\d{5}(?:-\d{4})?\b/g, "").trim();
    }
    if (/^(?:OR|Oregon)?\s*-?\s*\d+$/i.test(city)) city = "";
    return { zip, city, house, text };
  },

  normPlace(value) {
    return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  },

  milesBetween(a, b) {
    if (!a || !b || a.lat == null || b.lat == null || a.lng == null || b.lng == null) return Infinity;
    const toRad = (deg) => (Number(deg) * Math.PI) / 180;
    const dLat = toRad(b.lat - a.lat);
    const dLng = toRad(b.lng - a.lng);
    const lat1 = toRad(a.lat);
    const lat2 = toRad(b.lat);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
    return 2 * 3958.8 * Math.asin(Math.min(1, Math.sqrt(h)));
  },

  componentValue(components, type, field) {
    const list = components || [];
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if ((c.types || []).indexOf(type) >= 0) return String(c[field] || c.long_name || c.short_name || "");
    }
    return "";
  },

  readLatLng(loc) {
    if (!loc) return { lat: null, lng: null };
    const lat = typeof loc.lat === "function" ? loc.lat() : loc.lat;
    const lng = typeof loc.lng === "function" ? loc.lng() : loc.lng;
    return { lat: Number(lat), lng: Number(lng) };
  },

  readGoogleResult(result) {
    const comps = (result && result.address_components) || [];
    const point = this.readLatLng(result && result.geometry && result.geometry.location);
    const zipRaw = this.componentValue(comps, "postal_code", "short_name");
    const city =
      this.componentValue(comps, "locality", "long_name") ||
      this.componentValue(comps, "postal_town", "long_name") ||
      this.componentValue(comps, "sublocality", "long_name");
    return {
      lat: point.lat,
      lng: point.lng,
      label: (result && result.formatted_address) || "",
      zip: zipRaw ? zipRaw.slice(0, 5) : "",
      city,
      house: this.componentValue(comps, "street_number", "short_name"),
      route: this.componentValue(comps, "route", "long_name"),
      types: (result && result.types) || [],
      locationType: (result && result.geometry && result.geometry.location_type) || "",
      partial: !!(result && result.partial_match),
    };
  },

  readNominatimResult(hit) {
    const addr = (hit && hit.address) || {};
    const zipRaw = String(addr.postcode || "");
    return {
      lat: parseFloat(hit && hit.lat),
      lng: parseFloat(hit && hit.lon),
      label: (hit && hit.display_name) || "",
      zip: zipRaw ? zipRaw.slice(0, 5) : "",
      city: addr.city || addr.town || addr.village || addr.hamlet || addr.municipality || "",
      house: addr.house_number || "",
      route: addr.road || "",
      types: hit && hit.type ? [hit.type] : [],
      locationType: "",
      partial: false,
    };
  },

  resultConflicts(hit, hints, zipCenter) {
    const want = hints || {};
    if (!hit || !isFinite(hit.lat) || !isFinite(hit.lng)) return "That address could not be placed on the map.";
    if (want.zip && hit.zip && hit.zip !== want.zip) {
      return "The map match is in ZIP " + hit.zip + ", not " + want.zip + ".";
    }
    if (want.zip && zipCenter && isFinite(zipCenter.lat)) {
      const miles = this.milesBetween(hit, zipCenter);
      if (miles > this.MAX_ZIP_MILES) {
        return "The map match is about " + Math.round(miles) + " miles from ZIP " + want.zip + ".";
      }
    }
    const types = hit.types || [];
    const streetLevel = types.indexOf("street_address") >= 0 || types.indexOf("premise") >= 0 || !!hit.house;
    if (want.house && !streetLevel && (types.indexOf("route") >= 0 || types.indexOf("highway") >= 0 || !hit.house)) {
      if (want.zip || want.city) return "The map matched the highway, not the street number.";
    }
    if (want.city && hit.city && this.normPlace(hit.city) !== this.normPlace(want.city)) {
      if (!(want.zip && hit.zip === want.zip)) {
        return "The map match is in " + hit.city + ", not " + want.city + ".";
      }
    }
    return "";
  },

  scoreHit(hit, hints) {
    const want = hints || {};
    let score = 0;
    if (want.zip && hit.zip === want.zip) score += 100;
    if (want.city && hit.city && this.normPlace(hit.city) === this.normPlace(want.city)) score += 40;
    if (want.house && hit.house && String(hit.house) === String(want.house)) score += 50;
    const types = hit.types || [];
    if (types.indexOf("street_address") >= 0 || types.indexOf("premise") >= 0) score += 30;
    if (hit.locationType === "ROOFTOP") score += 20;
    else if (hit.locationType === "RANGE_INTERPOLATED") score += 12;
    if (types.length === 1 && types[0] === "route") score -= 40;
    if (hit.partial) score -= 2;
    return score;
  },

  pickBestHit(hits, hints, zipCenter) {
    const ranked = (hits || [])
      .map((hit) => ({ hit, conflict: this.resultConflicts(hit, hints, zipCenter) }))
      .filter((row) => !row.conflict)
      .sort((a, b) => this.scoreHit(b.hit, hints) - this.scoreHit(a.hit, hints));
    return ranked.length ? ranked[0].hit : null;
  },

  mismatchError(hints, detail) {
    const where = [hints && hints.city, hints && hints.zip].filter(Boolean).join(" ");
    const err = new Error(
      "Could not confirm that address" +
        (where ? " in " + where : "") +
        ". " +
        (detail || "The map match did not agree with the city or ZIP.") +
        " Check the street, city, and ZIP, then calculate the route again."
    );
    err.mismatch = true;
    return err;
  },

  async ensureGoogle(key) {
    if (!key) return false;
    if (window.google && window.google.maps && window.google.maps.DirectionsService) return true;
    if (this._googleLoading) return this._googleLoading;
    this._googleLoading = new Promise((resolve) => {
      const existing = document.getElementById("hd-google-js");
      if (existing) {
        existing.addEventListener("load", () => resolve(!!(window.google && window.google.maps)));
        existing.addEventListener("error", () => resolve(false));
        return;
      }
      const s = document.createElement("script");
      s.id = "hd-google-js";
      s.async = true;
      s.src = "https://maps.googleapis.com/maps/api/js?key=" + encodeURIComponent(key) + "&libraries=places";
      s.onload = () => resolve(!!(window.google && window.google.maps));
      s.onerror = () => resolve(false);
      document.head.appendChild(s);
    });
    return this._googleLoading;
  },

  nominatimSearch(query, limit) {
    const q = this.oregonizeQuery(query);
    const url =
      "https://nominatim.openstreetmap.org/search?format=json&limit=" + encodeURIComponent(limit || 5) +
      "&addressdetails=1&countrycodes=us" +
      "&viewbox=" + encodeURIComponent(this.OR_VIEWBOX) +
      "&bounded=1&q=" + encodeURIComponent(q);
    return fetch(url, { headers: { Accept: "application/json" } }).then((res) => {
      if (!res.ok) throw new Error("Geocoder unavailable (" + res.status + ")");
      return res.json();
    });
  },

  async zipCenterNominatim(zip) {
    const key = "osm:" + zip;
    if (this._zipCenters[key]) return this._zipCenters[key];
    const data = await this.nominatimSearch(zip + " Oregon", 1);
    if (!data || !data[0]) return null;
    const center = { lat: parseFloat(data[0].lat), lng: parseFloat(data[0].lon) };
    this._zipCenters[key] = center;
    return center;
  },

  async geocodeNominatim(address) {
    const hints = this.parseAddressHints(address);
    const data = await this.nominatimSearch(address, 5);
    if (!data || !data.length) throw new Error("Could not find that address. Check spelling and try again.");
    const hits = data.map((row) => this.readNominatimResult(row));
    let zipCenter = null;
    if (hints.zip) {
      try { zipCenter = await this.zipCenterNominatim(hints.zip); } catch (e) { zipCenter = null; }
    }
    const best = this.pickBestHit(hits, hints, zipCenter);
    if (!best) {
      const detail = this.resultConflicts(hits[0], hints, zipCenter);
      throw this.mismatchError(hints, detail);
    }
    return { lat: best.lat, lng: best.lng, label: best.label };
  },

  suggestNominatim(query) {
    const raw = (query || "").trim();
    if (raw.length < 3) return Promise.resolve([]);
    const q = this.oregonizeQuery(raw);
    const url =
      "https://nominatim.openstreetmap.org/search?format=json&limit=8&addressdetails=1&countrycodes=us" +
      "&viewbox=" + encodeURIComponent(this.OR_VIEWBOX) +
      "&bounded=1&q=" + encodeURIComponent(q);
    return fetch(url, { headers: { Accept: "application/json" } })
      .then((res) => (res.ok ? res.json() : []))
      .then((data) => this.preferStreetNumber((data || []).map((hit) => ({
        label: hit.display_name,
        lat: parseFloat(hit.lat),
        lng: parseFloat(hit.lon),
      })), raw))
      .catch(() => []);
  },

  debounceSuggest(query, cb, googleKey) {
    clearTimeout(this._suggestTimer);
    const q = (query || "").trim();
    if (q.length < 3) {
      cb([]);
      return;
    }
    this._suggestTimer = setTimeout(() => {
      if (this.hoverSuggest) return;
      this.suggestAddress(query, googleKey).then(cb);
    }, 300);
  },

  async suggestAddress(query, googleKey) {
    const q = (query || "").trim();
    if (q.length < 3) return [];
    const key = (googleKey || "").trim();
    if (key) {
      try {
        const viaServer = await this.suggestPlacesNew(q, key);
        if (viaServer.length) return this.preferStreetNumber(viaServer, q);
      } catch (e) { /* fall through */ }
      try {
        const ready = await this.ensureGoogle(key);
        if (ready) {
          const jsHits = await this.suggestGoogleJs(q);
          if (jsHits.length) return this.preferStreetNumber(jsHits, q);
        }
      } catch (e) { /* fall through */ }
    }
    return this.suggestNominatim(q);
  },

  suggestPlacesNew(query, key) {
    return fetch("/api/places", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: this.oregonizeQuery(query), key }),
    }).then((res) => (res.ok ? res.json() : { suggestions: [] }))
      .then((data) => data.suggestions || [])
      .catch(() => []);
  },

  suggestGoogleJs(query) {
    return new Promise((resolve) => {
      if (!window.google || !google.maps || !google.maps.places) {
        resolve([]);
        return;
      }
      const svc = new google.maps.places.AutocompleteService();
      const center = new google.maps.LatLng(this.ROGUE_CENTER.lat, this.ROGUE_CENTER.lng);
      svc.getPlacePredictions({
        input: this.oregonizeQuery(query),
        types: ["address"],
        componentRestrictions: { country: "us" },
        location: center,
        radius: this.ROGUE_RADIUS_M,
        locationBias: {
          radius: this.ROGUE_RADIUS_M,
          center,
        },
      }, (preds, status) => {
        if (status !== google.maps.places.PlacesServiceStatus.OK || !preds) {
          resolve([]);
          return;
        }
        resolve(preds.map((p) => ({
          label: p.description,
          placeId: p.place_id,
          main: p.structured_formatting && p.structured_formatting.main_text,
        })));
      });
    });
  },

  routeOSRM(from, to) {
    const path = `${from.lng},${from.lat};${to.lng},${to.lat}`;
    const url = `https://router.project-osrm.org/route/v1/driving/${path}?overview=full&geometries=geojson&steps=true`;
    return fetch(url).then((res) => {
      if (!res.ok) throw new Error("Router unavailable (" + res.status + ")");
      return res.json();
    }).then((data) => {
      if (!data.routes || !data.routes[0]) throw new Error("No driving route found between yard and job.");
      const r = data.routes[0];
      const steps = [];
      (r.legs || []).forEach((leg) => {
        (leg.steps || []).forEach((s) => {
          const name = s.name || "";
          const type = (s.maneuver && s.maneuver.type) || "continue";
          const modifier = (s.maneuver && s.maneuver.modifier) || "";
          const verb = [type, modifier].filter(Boolean).join(" ");
          const road = name ? ` onto ${name}` : "";
          steps.push({
            instruction: `${verb}${road}`.replace(/^\w/, (c) => c.toUpperCase()),
            miles: (s.distance || 0) / 1609.34,
            minutes: (s.duration || 0) / 60,
          });
        });
      });
      return {
        provider: "osrm",
        seconds: r.duration,
        meters: r.distance,
        miles: r.distance / 1609.34,
        geometry: r.geometry,
        steps,
      };
    });
  },

  googleBounds() {
    return new google.maps.LatLngBounds(
      { lat: 42.35 - 1.15, lng: -122.87 - 1.5 },
      { lat: 42.35 + 1.15, lng: -122.87 + 1.5 }
    );
  },

  googleGeocodeRequest(request) {
    return new Promise((resolve, reject) => {
      const geocoder = new google.maps.Geocoder();
      geocoder.geocode(request, (results, status) => {
        if (status === "OK" && results && results.length) resolve(results);
        else if (status === "ZERO_RESULTS") resolve([]);
        else reject(new Error("Google Geocoding: " + status));
      });
    });
  },

  async zipCenterGoogle(zip) {
    const key = "g:" + zip;
    if (this._zipCenters[key]) return this._zipCenters[key];
    const results = await this.googleGeocodeRequest({
      address: zip,
      componentRestrictions: { country: "US", postalCode: zip },
      region: "us",
    });
    if (!results.length) return null;
    const point = this.readLatLng(results[0].geometry && results[0].geometry.location);
    if (!isFinite(point.lat) || !isFinite(point.lng)) return null;
    this._zipCenters[key] = point;
    return point;
  },

  async geocodeGoogle(address) {
    const hints = this.parseAddressHints(address);
    const base = {
      address: this.oregonizeQuery(address),
      bounds: this.googleBounds(),
      region: "us",
    };
    const restricted = {
      country: "US",
      administrativeArea: "Oregon",
    };
    if (hints.zip) restricted.postalCode = hints.zip;
    if (hints.city) restricted.locality = hints.city;

    const collected = [];
    const tries = [];
    if (hints.zip || hints.city) {
      tries.push(Object.assign({}, base, { componentRestrictions: restricted }));
    }
    tries.push(Object.assign({}, base, {
      componentRestrictions: { country: "US", administrativeArea: "Oregon" },
    }));

    let lastError = null;
    let zipCenter = null;
    if (hints.zip) {
      try { zipCenter = await this.zipCenterGoogle(hints.zip); } catch (e) { zipCenter = null; }
    }

    for (let i = 0; i < tries.length; i++) {
      try {
        const results = await this.googleGeocodeRequest(tries[i]);
        results.forEach((row) => collected.push(this.readGoogleResult(row)));
        const best = this.pickBestHit(collected, hints, zipCenter);
        if (best) return { lat: best.lat, lng: best.lng, label: best.label };
      } catch (err) {
        lastError = err;
      }
    }

    if (collected.length) {
      const detail = this.resultConflicts(collected[0], hints, zipCenter) ||
        "The map match did not agree with the city or ZIP.";
      throw this.mismatchError(hints, detail);
    }
    if (lastError) throw lastError;
    throw new Error("Google Geocoding: ZERO_RESULTS");
  },

  routeGoogle(from, to) {
    return new Promise((resolve, reject) => {
      const svc = new google.maps.DirectionsService();
      svc.route({
        origin: { lat: from.lat, lng: from.lng },
        destination: { lat: to.lat, lng: to.lng },
        travelMode: google.maps.TravelMode.DRIVING,
      }, (result, status) => {
        if (status !== "OK" || !result.routes[0]) {
          reject(new Error("Google Directions: " + status));
          return;
        }
        const route = result.routes[0];
        const leg = route.legs[0];
        const steps = (leg.steps || []).map((s) => ({
          instruction: (s.instructions || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
          miles: (s.distance && s.distance.value ? s.distance.value : 0) / 1609.34,
          minutes: (s.duration && s.duration.value ? s.duration.value : 0) / 60,
        }));
        const path = [];
        route.overview_path.forEach((p) => path.push([p.lng(), p.lat()]));
        resolve({
          provider: "google",
          seconds: leg.duration.value,
          meters: leg.distance.value,
          miles: leg.distance.value / 1609.34,
          geometry: path.length ? { type: "LineString", coordinates: path } : null,
          steps,
          textDuration: leg.duration.text,
          textDistance: leg.distance.text,
        });
      });
    });
  },

  async route(fromAddr, toAddr, fromHint, googleKey) {
    let from = null;
    let to = null;
    const key = (googleKey || "").trim();
    const hint = fromHint && fromHint.lat
      ? { lat: fromHint.lat, lng: fromHint.lng, label: fromHint.address || fromAddr }
      : null;

    if (key) {
      const ready = await this.ensureGoogle(key);
      if (ready) {
        try {
          from = await this.geocodeGoogle(fromAddr);
          to = await this.geocodeGoogle(toAddr);
          const r = await this.routeGoogle(from, to);
          this.lastRoute = { from, to, ...r };
          return this.lastRoute;
        } catch (err) {
          if (err && err.mismatch) throw err;
          console.warn("Google routing failed, falling back to OSM", err);
        }
      }
    }

    try {
      from = await this.geocodeNominatim(fromAddr);
    } catch (err) {
      if (hint) from = hint;
      else throw err;
    }
    to = await this.geocodeNominatim(toAddr);
    const r = await this.routeOSRM(from, to);
    this.lastRoute = { from, to, ...r };
    return this.lastRoute;
  },

  async probe(address, googleKey) {
    const addr = (address || "").trim();
    if (!addr) return { provider: "", backup: true };
    const key = (googleKey || "").trim();
    if (key) {
      try {
        const ready = await this.ensureGoogle(key);
        if (ready) {
          const hit = await this.geocodeGoogle(addr);
          return { provider: "google", backup: false, hit };
        }
      } catch (err) {
        console.warn("Google maps probe failed", err && err.message);
      }
    }
    try {
      const hit = await this.geocodeNominatim(addr);
      return { provider: "nominatim", backup: true, hit };
    } catch (err) {
      return { provider: "", backup: true };
    }
  },
};
