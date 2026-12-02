#include "bindings/bindings.h"

extern "C" void plip_ios_stage_open_document(const char *url);
extern "C" void plip_ios_scan_document_inbox();
extern "C" void plip_ios_register_import_opener(void (*open)(const char *url));

int main(int argc, char * argv[]) {
	plip_ios_register_import_opener(plip_ios_stage_open_document);
	plip_ios_scan_document_inbox();
	ffi::start_app();
	return 0;
}
