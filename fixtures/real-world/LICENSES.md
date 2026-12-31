# Licenses and Attribution for `fixtures/real-world/`

Every file in this directory enters under one of two routes:

- **Route A (published upstream file):** verified upstream license (`CC-BY-4.0` or `BSD-3-Clause`), invented/synthetic event content, zero personal data.
- **Route B (generated locally by a real program):** invented generic release-review scenario, released under the repository's **MIT** license.

---

## Route A: Published Files

### 1. Case-centric event data for the production of Pizzas (`02-public-pizza.csv`, `20-public-pizza-excerpt.xes`)

- **Author:** Wil van der Aalst
- **Source:** Zenodo record `10.5281/zenodo.22641523` (`https://zenodo.org/records/22641523`)
- **License:** Creative Commons Attribution 4.0 International (`CC-BY-4.0`, `https://creativecommons.org/licenses/by/4.0/`)
- **Upstream files:**
  - `pizza-log.csv` (374,258 bytes, SHA-256 `ca90056ec71330f6394b15209c28a243b85d822fb2be887ed74b7897f59331ec`) — included verbatim as `02-public-pizza.csv`.
  - `pizza-log.xes` (2,150,145 bytes, SHA-256 `eab81c09db3101407aba500b27cec5f57d42c8d1b17122f324d83d081806b067`) — shortened to `20-public-pizza-excerpt.xes` by keeping the XML prologue, `<log>` opening attributes/extensions/globals/classifiers, and the first 150 `<trace>...</trace>` elements byte-for-byte, followed by `</log>`.

### 2. Process Mining from Information-Seeking Conversations (`21-public-no-case-names.xes`)

- **Authors:** Alexander Holstrup, Lasse Starklit, Andrea Burattin
- **Source:** Zenodo record `10.5281/zenodo.3625600` (`https://zenodo.org/records/3625600`)
- **License:** Creative Commons Attribution 4.0 International (`CC-BY-4.0`, `https://creativecommons.org/licenses/by/4.0/`)
- **Upstream file:**
  - `Experiment1_Synthetic.xes` (2,231 bytes, SHA-256 `aae4425751916d8e17cd3caa2af4f3078e790169cc8dd94e691460d6ca3ce7cb`) — included verbatim as `21-public-no-case-names.xes`. (Only the synthetic experiment file is used; real conversation logs from experiments 2 and 3 are excluded.)

### 3. PM4JS Core OCEL Examples (`24-public-ocel20-example.json`, `25-public-ocel10-example.json`)

- **Copyright holder:** Alessandro Berti (`pm4js/pm4js-core`)
- **Source:** `https://github.com/pm4js/pm4js-core` at commit `3eb7378dd5db8db72d7474454d69a455855b9e25`
- **License:** BSD 3-Clause License (`BSD-3-Clause`)
- **Upstream files:**
  - `examples/input_data/ocel20_example.jsonocel` (10,508 bytes, SHA-256 `a52ea6f1914feed5003ab5f0801570ac3adb2602d41c4c9624174214b85bbe61`) — included as `24-public-ocel20-example.json` with four invented first names in event attributes replaced (`"Mike"` -> `"clerk-1"`, `"Tania"` -> `"clerk-2"`, `"Luke"` -> `"clerk-3"`, `"Mario"` -> `"clerk-4"`).
  - `examples/input_data/example_log.jsonocel` (5,896 bytes, SHA-256 `0cc54517f2c6ed5cec6d0f45caec322473d0f4247b07fab1fb1cb0710f3a670d`) — included verbatim as `25-public-ocel10-example.json`.

#### BSD 3-Clause License Text (`pm4js/pm4js-core`)

```text
Copyright 2021 Alessandro Berti

Redistribution and use in source and binary forms, with or without modification,
are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its contributors
   may be used to endorse or promote products derived from this software without
   specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR
ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
(INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON
ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

---

## Route B: Generated Synthetic Files

Files `01`, `03`–`19`, `22`–`23`, and `26`–`30` (plus the generator scripts in `generate/`) are original synthetic release-review fixtures created for `open-flow-discovery` and are released under the repository's **MIT** license (see the top-level `LICENSE` file).
