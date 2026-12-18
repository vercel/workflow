#pragma once
#include <stddef.h>
#include <stdbool.h>

typedef struct World World;
typedef struct { const unsigned char *data; size_t len; bool failed; } Response;
World *workflow_local_new(void);
Response workflow_local_open(World *, const unsigned char *, size_t);
Response workflow_local_request(World *, const unsigned char *, size_t);
void workflow_local_free(World *);
