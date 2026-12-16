import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
} from '@nestjs/common';
import {
  Role,
  zCreateUserTagRequest,
  zUpdateUserTagRequest,
} from '@nyabase/common';
import { CurrentActor, RequireRole } from '../iam/decorators.js';
import type { Actor } from '../iam/actor.js';
import { UserTagsService } from './user-tags.service.js';

/** Administrator-managed user tags used for user organization and OIDC client authorization. */
@Controller('admin/user-tags')
@RequireRole(Role.UserAdmin)
export class AdminUserTagsController {
  constructor(private readonly userTags: UserTagsService) {}

  @Get()
  list() {
    return this.userTags.list();
  }

  @Post()
  create(@Body() body: unknown, @CurrentActor() actor: Actor) {
    return this.userTags.create(actor, zCreateUserTagRequest.parse(body));
  }

  @Patch(':id')
  update(@Param('id') id: string, @Body() body: unknown, @CurrentActor() actor: Actor) {
    return this.userTags.update(actor, id, zUpdateUserTagRequest.parse(body));
  }

  @Delete(':id')
  @HttpCode(200)
  delete(@Param('id') id: string, @CurrentActor() actor: Actor) {
    return this.userTags.delete(actor, id);
  }
}
