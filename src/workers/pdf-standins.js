// Adds the built-ins PDF.js's legacy worker expects and an older browser lacks
// (see src/ui/viewer/pdf-support.js).
import { addStandIns } from '../ui/viewer/pdf-support.js';

addStandIns();
