const fs = require('node:fs');
const path = require('node:path');

const sourceDirectory = path.join(__dirname, '..', 'src');
const outputDirectory = path.join(__dirname, '..', 'dist');

const relativePaths = fs.readdirSync(sourceDirectory, {
	recursive: true
});

for (const relativePath of relativePaths) {
	const segments = relativePath.split(path.sep);

	if (segments.some(segment => segment.startsWith('.'))) {
		continue;
	}

	if (relativePath.endsWith('.ts')) {
		continue;
	}

	const sourcePath = path.join(sourceDirectory, relativePath);

	if (!fs.statSync(sourcePath).isFile()) {
		continue;
	}

	const outputPath = path.join(outputDirectory, relativePath);

	fs.mkdirSync(path.dirname(outputPath), {
		recursive: true
	});

	fs.copyFileSync(sourcePath, outputPath);
}
